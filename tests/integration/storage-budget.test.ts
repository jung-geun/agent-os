import {randomUUID} from 'node:crypto';
import {link,lstat,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {StorageCleaner} from '../../apps/control/src/storage-clean.ts';
import {conversationScratch} from '../../apps/control/src/native-scratch.ts';
import {measureStorageHome} from '../../apps/control/src/storage-inventory.ts';

const GiB=1024**3,hour=3_600_000;
let base:string,home:string;
beforeEach(async()=>{base=await realpath(await mkdtemp(join(tmpdir(),'aos-b-')));home=join(base,'home');await mkdir(home);});
afterEach(async()=>{await rm(base,{recursive:true,force:true});});

it('measures real allocated blocks once for a hardlink and ignores symlink targets',async()=>{
 const outside=join(base,'outside');await mkdir(outside);await mkdir(join(home,'update','cache'),{recursive:true});
 await writeFile(join(outside,'unrelated'),Buffer.alloc(2**20,2));await symlink(outside,join(home,'outside'));
 const data=join(home,'update','cache','example');await writeFile(data,Buffer.alloc(2**18,1));
 const first=await measureStorageHome(home,Date.now());
 await link(data,join(home,'same-file'));const again=await measureStorageHome(home,Date.now());
 expect(again.used).toBe(first.used);
 expect(again.areas.some(r=>r.name==='outside')).toBe(false);
 expect(again.areas.find(r=>r.name==='update/cache')?.bytes).toBeGreaterThanOrEqual(2**18);
 expect(again.areas.reduce((total,r)=>total+r.bytes,0)).toBe(again.used);
});

it('uses the default share and owner override, only runs class A on idle, and caps the early cleanup batch',async()=>{
 let now=Date.now(),used=11*GiB,busy=false,reads=0;
 const service=new StorageCleaner({home,leader:()=>true,now:()=>now,openPaths:async()=>[],space:async()=>({free:70*GiB,total:100*GiB}),idle:()=>!busy,
  scratchFinished:async()=>now-2*24*hour,inventory:async(_home,at)=>{reads++;return {at,used,areas:[]};}});
 await service.settings({areas:['scratch','worktree']});await service.runAutomatic('scheduled');
 expect(await service.budget(true)).toMatchObject({used:11*GiB,limit:10*GiB,exceeded:true});
 await service.settings({budgetGb:12});expect(await service.budget()).toMatchObject({limit:12*GiB,exceeded:false});
 await service.settings({budgetGb:null});
 const scratch=await Promise.all(Array.from({length:8},()=>conversationScratch(home,randomUUID())));
 const stays=join(home,'worktrees','unknown','work');await mkdir(stays,{recursive:true});
 busy=true;await service.tick();expect((await service.view()).history).toEqual([]);
 busy=false;await service.tick();
 const [result]=(await service.view()).history;expect(result?.source).toBe('budget');
 expect(result?.items).toHaveLength(5);expect(result?.items.every(item=>item.class==='A'&&item.status==='removed')).toBe(true);
 await service.tick();expect((await service.view()).history).toHaveLength(1);expect(reads).toBe(1);
 expect((await Promise.all(scratch.map(path=>lstat(path).catch(()=>null)))).filter(Boolean)).toHaveLength(3);
 expect(await lstat(stays)).toBeDefined();
 now+=hour;used=8*GiB;await service.tick();expect(await service.budget()).toMatchObject({exceeded:false});
 expect((await service.view()).history).toHaveLength(1);expect(reads).toBe(2);
});
