import {execFileSync} from 'node:child_process';
import {lstat,mkdtemp,mkdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {StorageCleaner,type StorageDeps} from '../../apps/control/src/storage-clean.ts';
import {tempProof,type TempExec} from '../../apps/control/src/storage-tmp.ts';

const day=86_400_000;
let base:string,root:string,home:string,clock:number,rows:TempExec[];
beforeEach(async()=>{
 base=await realpath(await mkdtemp(join(tmpdir(),'aos-st-')));root=join(base,'sys');home=join(base,'home');
 await mkdir(root);await mkdir(home);rows=[];clock=Date.now();
});
afterEach(async()=>{await rm(base,{recursive:true,force:true});});
async function evidence(name:string){
 const path=join(root,name),created=(await lstat(path)).birthtimeMs,command='mkdir /tmp/'+name;
 rows.push({session:name,started:created-10,ended:created+10,command,summary:'$ '+command+'\n\n[exit code 0]'});
 return path;
}
async function entry(name:string){await mkdir(join(root,name));return evidence(name);}
const cleaner=(deps:Partial<StorageDeps>={})=>new StorageCleaner({home,systemTemp:root,leader:()=>true,now:()=>clock,tempExecs:async()=>rows,scratchFinished:async()=>clock-5*day,openPaths:async()=>[],...deps});
const git=(dir:string,...args:string[])=>execFileSync('git',['-c','user.name=AgentOS Test','-c','user.email=test@example.invalid','-C',dir,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
function committed(dir:string){git(dir,'init','-q');git(dir,'commit','--allow-empty','-qm','base');git(dir,'update-ref','refs/remotes/origin/main','HEAD');}

it('only accepts exact locally successful creations, including a generated mktemp name',()=>{
 const command='mktemp -d /private/tmp/sample.XXXXXX',row={session:'s',command,started:1,ended:2,summary:'$ '+command+'\n/private/tmp/sample.a1B2c3\n[exit code 0]'};
 expect(tempProof(row)?.name).toBe('sample.a1B2c3');
 for(const [cmd,name] of [
  ['cp -R /work/source /private/tmp/copy','copy'],['git clone --depth=1 https://example.invalid/src /tmp/clone','clone'],
  ['git worktree add -b agentos/test /tmp/linked HEAD','linked'],
 ])expect(tempProof({...row,command:cmd!,summary:'$ '+cmd+'\n\n[exit code 0]'})?.name).toBe(name);
 for(const cmd of ['mkdir -p /tmp/a','mkdir /tmp/a && true','ls /tmp/a','mkdir /tmp/../a','mkdir /tmp/a/b','mkdir /tmp/$a','cp -R /repo /tmp/copy; true','git clone $repo /tmp/clone','git worktree add /tmp/link $(echo HEAD)']){
  expect(tempProof({...row,command:cmd,summary:'$ '+cmd+'\n\n[exit code 0]'})).toBeNull();
 }
 expect(tempProof({...row,summary:row.summary.replace('code 0','code 1')})).toBeNull();
 expect(tempProof({...row,summary:row.summary.replace('code 0','code 0; ran in Docker')})).toBeNull();
});

it('cleans only class A at 24h; does not touch unknown, replaced, symlink or process-held entries',async()=>{
 const a=await entry('owned'),busy=await entry('busy'),stale=await entry('stale');
 const unknown=join(root,'other');await mkdir(unknown);await symlink(unknown,join(root,'link'));
 rows.push({...rows[0]!,command:'mkdir /tmp/link',summary:'$ mkdir /tmp/link\n\n[exit code 0]'});
 const staleProof=rows.find(row=>row.session==='stale')!;staleProof.started-=day;staleProof.ended-=day;
 for(const dir of [a,busy,stale,unknown])await mkdir(join(dir,'node_modules'));
 let open=[join(busy,'node_modules','held')];const service=cleaner({openPaths:async()=>open});
 expect((await service.preview(['system-tmp'])).items).toEqual([]);
 clock+=2*day;
 const preview=await service.preview(['system-tmp']);
 expect(preview.items.map(i=>[i.class,i.paths[0]])).toEqual([['A',join(a,'node_modules')]]);
 open=[join(a,'node_modules','now-open')];
 expect((await service.apply(preview.id,preview.items.map(i=>i.id),'owner')).items[0]?.status).toBe('skipped');
 open=[];const applied=await service.manual('owner',['system-tmp']);
 expect(applied.entry?.items[0]?.status).toBe('removed');
 for(const path of [a,busy,stale,unknown,join(root,'link')])expect(await lstat(path)).toBeDefined();
});

it('preserves nested, dirty, untracked, unpushed and unreachable Git; removes clean registered worktrees through Git',async()=>{
 const normal=await entry('plain'),untracked=await entry('untracked'),dirty=await entry('dirty'),unpushed=await entry('unpushed'),unreachable=await entry('unreachable'),nested=await entry('nested'),clean=await entry('clean');
 for(const dir of [untracked,dirty,unpushed,unreachable,clean])committed(dir);
 await writeFile(join(untracked,'new.txt'),'work');
 await writeFile(join(dirty,'tracked'),'base');git(dirty,'add','tracked');git(dirty,'commit','-qm','track');git(dirty,'update-ref','refs/remotes/origin/main','HEAD');await writeFile(join(dirty,'tracked'),'edit');
 git(unpushed,'commit','--allow-empty','-qm','not pushed');
 await writeFile(join(unreachable,'extra'),'object');git(unreachable,'hash-object','-w','extra');await rm(join(unreachable,'extra'));
 const inside=join(nested,'repo');await mkdir(inside);committed(inside);
 const main=join(base,'main');await mkdir(main);committed(main);
 const linked=join(root,'linked');git(main,'worktree','add','--detach',linked);await evidence('linked');
 clock+=4*day;
 const service=cleaner(),preview=await service.preview(['system-tmp']);
 expect(preview.items.map(i=>i.paths[0]).sort()).toEqual([normal,linked,clean].sort());
 expect(preview.refused.map(i=>i.paths[0]).sort()).toEqual([untracked,dirty,unpushed,unreachable,nested].sort());
 const result=await service.apply(preview.id,preview.items.map(i=>i.id),'owner');
 expect(result.items.map(i=>i.status)).toEqual(['removed','removed','removed']);
 expect(git(main,'worktree','list','--porcelain')).not.toContain(linked);
});

it('leaves tracked build output and nested Git inside caches; detects changed descendants',async()=>{
 const a=await entry('repo');committed(a);
 await mkdir(join(a,'dist'));await mkdir(join(a,'node_modules'));await mkdir(join(a,'.venv'));
 await writeFile(join(a,'dist','tracked'),'tracked');await writeFile(join(a,'.gitignore'),'node_modules\n.venv\n');
 git(a,'add','-A');git(a,'commit','-qm','track');git(a,'update-ref','refs/remotes/origin/main','HEAD');
 committed(join(a,'node_modules'));
 clock+=4*day;
 const service=cleaner(),preview=await service.preview(['system-tmp']);
 expect(preview.items.map(i=>i.paths[0])).toEqual([join(a,'.venv')]);
 await writeFile(join(a,'dist','tracked'),'new unsaved work');
 expect((await service.apply(preview.id,preview.items.map(i=>i.id),'owner')).items[0]?.status).toBe('skipped');
 expect((await cleaner({openPaths:async()=>{throw new Error('lsof failed');}}).preview(['system-tmp'])).items).toEqual([]);
});
