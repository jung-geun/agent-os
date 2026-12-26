import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,realpath,rename,rm,symlink,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import {StorageCleaner,type StorageDeps,type WorktreeLike} from '../../apps/control/src/storage-clean.ts';

const DAY=86_400_000,HOUR=3_600_000,GIB=1024**3;
const scratch:string[]=[];
afterEach(async()=>{for(const dir of scratch.splice(0))await rm(dir,{recursive:true,force:true});});
const git=(cwd:string,...args:string[])=>execFileSync('git',args,{cwd,encoding:'utf8',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}}).trim();
async function put(path:string,data='test data',old=false){await writeFile(path,data);if(old)await utimes(path,1,1);}
async function fixture(){
 // The cleaner refuses paths through a link, and macOS' temporary folder is one (/var -> /private/var).
 const home=await realpath(await mkdtemp(join(tmpdir(),'storage-')));scratch.push(home);
 const repo=join(home,'owner-repo'),dir=join(home,'worktrees','a','b');
 await mkdir(repo);await mkdir(join(home,'worktrees','a'),{recursive:true});
 git(repo,'init','-q','-b','main');git(repo,'config','user.name','Storage Test');git(repo,'config','user.email','storage@example.invalid');
 await put(join(repo,'source.txt'));await put(join(repo,'.gitignore'),'node_modules/\ndist/\nprivate-note\n');git(repo,'add','.');git(repo,'commit','-qm','base');
 git(repo,'worktree','add','-qb','agentos/child',dir);
 const time={now:Date.UTC(2026,11,20,12),free:30*GIB,total:100*GIB};
 const record:WorktreeLike={id:'child-1',mode:'git',state:'finished',repo,gitDir:join(repo,'.git'),dir,branch:'agentos/child',createdAt:new Date(time.now-15*DAY).toISOString(),finishedAt:new Date(time.now-10*DAY).toISOString(),removedAt:null,runIds:['run-1']};
 const active={running:false,open:[] as string[],leader:true,idle:true,unknown:false,paths:[] as string[]};
 function cleaner(patch:Partial<StorageDeps>={}){return new StorageCleaner({home,now:()=>time.now,records:async()=>[structuredClone(record)],runActive:()=>active.running,protectedPaths:async()=>active.paths,openPaths:async()=>{if(active.unknown)throw new Error('process check unavailable');return active.open;},leader:()=>active.leader,idle:()=>active.idle,space:async()=>({free:time.free,total:time.total}),...patch});}
 async function output(folder='node_modules'){const path=join(dir,folder);await mkdir(path,{recursive:true});await put(join(path,'generated.txt'));return path;}
 return {home,repo,dir,time,record,active,cleaner,output};
}

describe('storage cleanup in temporary AgentOS homes',()=>{
 it('dry run is read-only and class A removes only selected ignored, untracked output',async()=>{
  const f=await fixture(),mods=await f.output(),dist=await f.output('dist'),clean=f.cleaner();
  const {preview,entry}=await clean.manual('cli',['node-modules'],true);
  expect(entry).toBeNull();expect(preview.items).toMatchObject([{area:'node-modules',class:'A',paths:[mods]}]);
  expect(existsSync(join(f.home,'storage-clean'))).toBe(false);
  const result=await clean.apply(preview.id,[preview.items[0]!.id],'cli');
  expect(result.items).toMatchObject([{status:'removed',class:'A'}]);expect(existsSync(mods)).toBe(false);expect(existsSync(dist)).toBe(true);
  expect(existsSync(join(f.dir,'source.txt'))).toBe(true);
 });
 it.each([
  ['dirty',async(f:Awaited<ReturnType<typeof fixture>>)=>put(join(f.dir,'source.txt'),'keep me'),/커밋하지 않은/],
  ['untracked',async(f:Awaited<ReturnType<typeof fixture>>)=>put(join(f.dir,'untracked.txt'),'keep me'),/추적하지 않는/],
  ['valuable ignored',async(f:Awaited<ReturnType<typeof fixture>>)=>put(join(f.dir,'private-note'),'keep me'),/다시 만들 수 없/],
  ['running or resumable run',async(f:Awaited<ReturnType<typeof fixture>>)=>{f.active.running=true;},/이어갈/],
  ['open process',async(f:Awaited<ReturnType<typeof fixture>>)=>{f.active.open=[join(f.dir,'source.txt')];},/프로세스/],
  ['unknown process state',async(f:Awaited<ReturnType<typeof fixture>>)=>{f.active.unknown=true;},/확인할 수 없어/],
  ['owner project',async(f:Awaited<ReturnType<typeof fixture>>)=>{f.active.paths=[join(f.dir,'source.txt')];},/소유자가 선택/],
  ['locked Git worktree',async(f:Awaited<ReturnType<typeof fixture>>)=>{git(f.repo,'worktree','lock',f.dir);},/잠겨/],
 ])('refuses a %s worktree',async(_what,change,reason)=>{
  const f=await fixture(),clean=f.cleaner();await change(f);
  const view=await clean.preview(['worktree']);expect(view.items).toEqual([]);
  expect(view.refused).toEqual(expect.arrayContaining([expect.objectContaining({class:'C',paths:[f.dir],refused:expect.stringMatching(reason)})]));
  expect(existsSync(f.dir)).toBe(true);
 });
 it('never treats tracked dist or dependencies as disposable',async()=>{
  const f=await fixture(),clean=f.cleaner(),mods=await f.output(),dist=await f.output('dist');
  git(f.dir,'add','-f',mods,dist);git(f.dir,'commit','-qm','tracked outputs');
  expect((await clean.preview(['node-modules','build-cache'])).items).toEqual([]);
 });
 it('refuses symlinked roots and never scans or deletes through a symlinked cache ancestor',async()=>{
  const f=await fixture(),clean=f.cleaner(),moved=join(f.home,'owner-moved');await rename(f.dir,moved);await symlink(moved,f.dir);
  const outside=join(f.home,'owner-cache');await mkdir(join(outside,'cache'),{recursive:true});await put(join(outside,'cache','old.tgz'),'safe',true);await put(join(outside,'cache','new.tgz'));
  await symlink(outside,join(f.home,'update'));
  const preview=await clean.preview(['worktree','update-cache']);expect(preview.items).toEqual([]);expect(preview.refused[0]?.reason).toMatch(/심볼릭 링크/);
  expect(await readFile(join(outside,'cache','old.tgz'),'utf8')).toBe('safe');expect(existsSync(moved)).toBe(true);
 });
 it('an item whose file is replaced after preview stays untouched',async()=>{
  const f=await fixture(),dir=join(f.home,'update','cache');await mkdir(dir,{recursive:true});const file=join(dir,'old.tgz');await put(file,'old',true);await put(join(dir,'new.tgz'));
  const clean=f.cleaner({beforeItem:async()=>{await put(file,'new valuable content');}});
  const {entry}=await clean.manual('cli',['update-cache']);expect(entry?.items).toMatchObject([{status:'skipped'}]);expect(await readFile(file,'utf8')).toBe('new valuable content');
 });
 it('a nested ignored file edited after preview blocks directory removal',async()=>{
  const f=await fixture(),dir=await f.output(),file=join(dir,'generated.txt');
  const clean=f.cleaner({beforeItem:async()=>put(file,'changed after preview')});
  const {entry}=await clean.manual('owner',['node-modules']);
  expect(entry?.items).toMatchObject([{status:'skipped'}]);expect(await readFile(file,'utf8')).toBe('changed after preview');
 });
 it('does not follow symlinks inside ignored dependencies',async()=>{
  const f=await fixture(),dir=await f.output(),outside=join(f.home,'owner-file');await put(outside,'keep me');await symlink(outside,join(dir,'link'));
  const {entry}=await f.cleaner().manual('owner',['node-modules']);expect(entry?.items[0]?.status).toBe('removed');
  expect(await readFile(outside,'utf8')).toBe('keep me');
 });
 it('fails closed on unreadable settings instead of resetting the owner rules and history',async()=>{
  const f=await fixture();const d=join(f.home,'storage-clean');await mkdir(d);await put(join(d,'state.json'),'{');
  const clean=f.cleaner();await expect(clean.preview()).rejects.toMatchObject({code:'storage_state_unreadable'});
  expect(await readFile(join(d,'state.json'),'utf8')).toBe('{');
 });
 it('rechecks run, worktree record, open files and git status between preview and B removal',async()=>{
  for(const change of ['running','state','open','dirty'] as const){
   const f=await fixture();const clean=f.cleaner({beforeItem:async()=>{
    if(change==='running')f.active.running=true;else if(change==='state')f.record.state='active';else if(change==='open')f.active.open=[f.dir];else await put(join(f.dir,'fresh-note'),'keep');
   }});
   const {preview,entry}=await clean.manual('owner',['worktree']);expect(preview.items).toMatchObject([{class:'B'}]);
   expect(entry?.items).toMatchObject([{status:'skipped'}]);expect(existsSync(f.dir)).toBe(true);
  }
 });
 it('saves a commit not reachable from another branch, keeps the branch, restores the exact commit within 14 days',async()=>{
  const f=await fixture(),clean=f.cleaner();await put(join(f.dir,'source.txt'),'child work');git(f.dir,'commit','-qam','child only');
  const head=git(f.dir,'rev-parse','HEAD'),oldMain=git(f.repo,'rev-parse','main');
  const {preview,entry}=await clean.manual('owner',['worktree']);
  expect(preview.items).toMatchObject([{class:'B',saves:true}]);expect(entry?.items).toMatchObject([{status:'removed'}]);expect(existsSync(f.dir)).toBe(false);
  expect(git(f.repo,'rev-parse','agentos/child')).toBe(head);
  const item=entry!.items[0]!;expect(item.restore?.until).toBe(f.time.now+14*DAY);expect(git(f.repo,'rev-parse',item.restore!.ref!)).toBe(head);
  git(f.repo,'update-ref','refs/heads/agentos/child',oldMain);
  expect((await clean.restore(entry!.id,item.id)).status).toBe('restored');expect(git(f.dir,'rev-parse','HEAD')).toBe(head);
  expect(git(f.repo,'rev-parse','agentos/child')).toBe(oldMain);
 });
 it('refuses removal if the otherwise-unreachable commit cannot be saved',async()=>{
  const f=await fixture();await put(join(f.dir,'source.txt'),'unreachable');git(f.dir,'commit','-qam','child only');
  const clean=f.cleaner({git:async(args,cwd)=>{if(args[0]==='update-ref')throw new Error('ref write failed');return execFileSync('git',args,{cwd,encoding:'utf8'});}});
  const {entry}=await clean.manual('owner',['worktree']);expect(entry?.items).toMatchObject([{status:'failed',reason:'ref write failed'}]);expect(existsSync(f.dir)).toBe(true);
 });
 it('can restore from a durable pending journal when Git removed the tree before returning an error',async()=>{
  const f=await fixture(),head=git(f.dir,'rev-parse','HEAD');const clean=f.cleaner({git:async(args,cwd)=>{
   const result=execFileSync('git',args,{cwd,encoding:'utf8'});
   if(args[1]==='worktree'&&args[2]==='remove')throw new Error('completion not confirmed');
   return result;
  }});
  const {entry}=await clean.manual('owner',['worktree']);expect(entry?.items).toMatchObject([{status:'pending',reason:'completion not confirmed'}]);
  expect(existsSync(f.dir)).toBe(false);
  const next=f.cleaner(),history=(await next.view()).history[0]!;expect(history.id).toBe(entry!.id);
  expect((await next.restore(history.id,history.items[0]!.id)).status).toBe('restored');expect(git(f.dir,'rev-parse','HEAD')).toBe(head);
 });
 it('only removes old, unused AgentOS-owned temp entries, not symlinks or owner projects',async()=>{
  const f=await fixture(),dir=join(f.home,'browser','tmp');await mkdir(dir,{recursive:true});
  const old=join(dir,'old'),recent=join(dir,'recent'),inUse=join(dir,'open'),owner=join(dir,'owner');
  await put(old,'temporary',true);await put(inUse,'open',true);await put(owner,'project',true);await put(recent);
  await symlink(owner,join(dir,'link'));f.active.open=[inUse];f.active.paths=[owner];
  const {preview,entry}=await f.cleaner().manual('owner',['temp']);
  expect(preview.items.map(item=>item.paths)).toEqual([[old]]);expect(entry?.items[0]?.status).toBe('removed');
  expect([recent,inUse,owner,join(dir,'link')].every(existsSync)).toBe(true);
 });
 it('expires restoration after 14 days and rejects an occupied path',async()=>{
  const f=await fixture(),clean=f.cleaner();const {entry}=await clean.manual('owner',['worktree']);
  expect(entry?.items[0]?.status).toBe('removed');await mkdir(f.dir);await expect(clean.restore(entry!.id,entry!.items[0]!.id)).rejects.toMatchObject({status:409});
  f.time.now+=14*DAY+1;await expect(clean.restore(entry!.id,entry!.items[0]!.id)).rejects.toMatchObject({code:'expired'});
 });
 it('exclusive lock rejects concurrent generations and losing leadership stops before deletion',async()=>{
  const f=await fixture(),mods=await f.output(),started=Promise.withResolvers<void>(),finish=Promise.withResolvers<void>();
  const old=f.cleaner({beforeItem:async()=>{started.resolve();await finish.promise;}}),next=f.cleaner({leader:()=>true});
  const a=await old.preview(['node-modules']),b=await next.preview(['node-modules']);
  const pending=old.apply(a.id,a.items.map(i=>i.id),'owner');await started.promise;
  try{await expect(next.apply(b.id,b.items.map(i=>i.id),'owner')).rejects.toMatchObject({code:'busy'});}finally{f.active.leader=false;finish.resolve();}
  expect((await pending).cancelled).toBe(true);expect(existsSync(mods)).toBe(true);
  expect((await next.apply(b.id,b.items.map(i=>i.id),'owner')).items[0]?.status).toBe('removed');
 });
 it('takes over the lock of a process that is gone, never one of a living process or one it cannot read',async()=>{
  const f=await fixture(),mods=await f.output(),clean=f.cleaner(),dir=join(f.home,'storage-clean'),path=join(dir,'lock');await mkdir(dir,{recursive:true});
  const gone=Number(execFileSync(process.execPath,['-p','process.pid'],{encoding:'utf8'}));
  const run=async()=>{const preview=await clean.preview(['node-modules']);return clean.apply(preview.id,preview.items.map(item=>item.id),'owner');};
  for(const held of [JSON.stringify({pid:process.pid,at:0,token:'alive'}),'{']){
   await writeFile(path,held);await expect(run()).rejects.toMatchObject({code:'busy'});
   expect(await readFile(path,'utf8')).toBe(held);expect(existsSync(mods)).toBe(true);
  }
  await writeFile(path,JSON.stringify({pid:gone,at:0,token:'dead'}));
  expect((await run()).items[0]?.status).toBe('removed');expect(existsSync(mods)).toBe(false);expect(existsSync(path)).toBe(false);
 });
 it('cancellation before removal stops with no deletes',async()=>{
  const f=await fixture(),mods=await f.output();const clean=f.cleaner({beforeItem:async()=>{expect(clean.cancel()).toBe(true);}});
  const {entry}=await clean.manual('owner',['node-modules']);expect(entry).toMatchObject({cancelled:true,items:[{status:'skipped'}]});expect(existsSync(mods)).toBe(true);
 });
 it('reports signed actual volume delta separately from the allocated estimate',async()=>{
  const f=await fixture();await f.output();const clean=f.cleaner({beforeItem:async()=>{f.time.free-=GIB;}});
  const {entry}=await clean.manual('cli',['node-modules']);expect(entry).toMatchObject({freeBefore:30*GIB,freeAfter:29*GIB,freed:-GIB});expect(entry!.estimated).toBeGreaterThan(0);
 });
 it('only one notice per low-space episode; low-space run waits for idle and happens sooner than daily',async()=>{
  const f=await fixture(),notices:string[]=[],clean=f.cleaner({notify:text=>{notices.push(text);}});await clean.settings({areas:['node-modules']});
  await clean.tick();expect((await clean.view()).last).toBe(f.time.now);
  const mods=await f.output();f.time.now+=30*60_000;f.time.total=200*GIB;f.time.free=16*GIB;f.active.idle=false;
  await clean.tick();await clean.tick();expect(notices).toHaveLength(1);expect(existsSync(mods)).toBe(true);
  f.active.idle=true;await clean.tick();expect((await clean.view()).history[0]?.source).toBe('low-space');expect(existsSync(mods)).toBe(false);
  f.time.free=40*GIB;await clean.checkSpace();f.time.free=14*GIB;f.time.total=100*GIB;await clean.checkSpace();expect(notices).toHaveLength(2);
 }); it('tarsus-busy: agents that never pause do not put the cleaning off for ever',async()=>{
  const f=await fixture(),notices:string[]=[],clean=f.cleaner({notify:text=>{notices.push(text);}});await clean.settings({areas:['node-modules']});
  await clean.tick();const mods=await f.output();f.active.idle=false;
  // One interval late: still waits for a quiet moment. Two: it goes on beside the running agents.
  f.time.now+=25*HOUR;await clean.tick();expect(existsSync(mods)).toBe(true);
  f.time.now+=24*HOUR;f.active.running=true;await clean.tick();expect(existsSync(mods)).toBe(true);
  f.active.running=false;f.time.now+=48*HOUR;await clean.tick();expect(existsSync(mods)).toBe(false);
  expect((await clean.view()).history[0]).toMatchObject({source:'scheduled'});
 });

 it('runs prevention after the child retention window without deleting the worktree',async()=>{
  const f=await fixture(),clean=f.cleaner();const mods=await f.output(),dist=await f.output('dist');
  f.record.finishedAt=new Date(f.time.now-5*HOUR).toISOString();await clean.tick();expect(existsSync(mods)).toBe(true);
  f.time.now+=2*HOUR;await clean.tick();expect((await clean.view()).history[0]).toMatchObject({source:'finished-child'});
  expect(existsSync(mods)).toBe(false);expect(existsSync(dist)).toBe(false);expect(existsSync(f.dir)).toBe(true);
 });
 it('lists attachments and vault paths as C, and non-AgentOS output names are not eligible',async()=>{
  const f=await fixture(),dir=join(f.home,'native-workspace','.agentos','tool-output');await mkdir(dir,{recursive:true});
  await mkdir(join(f.home,'private'));await mkdir(join(f.home,'artifacts'));await mkdir(join(f.home,'native-agent'));
  const known=join(dir,'2026-12-01T01-02-03-456Z-abcdef00.txt'),other=join(dir,'unique-notes.txt');await put(known,'generated',true);await put(other,'valuable',true);
  const clean=f.cleaner(),preview=await clean.preview();expect(preview.refused.map(item=>item.label)).toEqual(expect.arrayContaining(['artifacts','native-agent','private']));
  expect(preview.items.find(item=>item.area==='tool-output')?.paths).toEqual([known]);
  await clean.apply(preview.id,preview.items.filter(i=>i.area==='tool-output').map(i=>i.id),'owner');expect(existsSync(known)).toBe(false);expect(existsSync(other)).toBe(true);
 });
});
