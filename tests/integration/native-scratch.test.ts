import {mkdtemp,mkdir,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {conversationScratch,scratchRoot,scratchSession,scratchTmpDir,workspaceConversationScratch} from '../../apps/control/src/native-scratch.ts';
import {StorageCleaner} from '../../apps/control/src/storage-clean.ts';

it('isolates conversations, retains identity, and refuses symlink roots and overlong TMPDIR',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'aos-s-')));
 try{
  const main=randomUUID(),child=randomUUID(),dir=await conversationScratch(home,main);
  expect(dir).toBe(await conversationScratch(home,main));
  expect(dir).not.toBe(await conversationScratch(home,child));
  expect(scratchSession(dir.split('/').at(-1)!)).toBe(main);
  expect(scratchTmpDir('/'+'한'.repeat(27))).toBeUndefined();
  expect(scratchTmpDir('/'+'a'.repeat(79))).toHaveLength(80);
  await rm(scratchRoot(home),{recursive:true});await symlink(home,scratchRoot(home));
  await expect(conversationScratch(home,main)).rejects.toThrow('Unsafe');
 }finally{await rm(home,{recursive:true,force:true});}
});

it('cleans an idle finished scratch folder, but rechecks activity and preserves Git, unknown and open folders',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'aos-s-'))),now=Date.now();
 try{
  const sessions=Array.from({length:6},()=>randomUUID());
  const [good,late,git,unknown,busy,recent]=await Promise.all(sessions.map(id=>conversationScratch(home,id)));
  await mkdir(join(git!,'.git'));await writeFile(join(good!,'tmp'),'abc');
  const finished=new Map<string,number>(sessions.map(id=>[id,now-25*3_600_000]));finished.delete(sessions[3]!);finished.set(sessions[5]!,now-3_600_000);
  const cleaner=new StorageCleaner({home,leader:()=>true,now:()=>now,openPaths:async()=>[join(busy!,'open')],scratchFinished:async id=>finished.get(id)??null});
  const preview=await cleaner.preview(['scratch']);
  expect(preview.items.flatMap(i=>i.paths).sort()).toEqual([good,late].sort());
  expect(preview.refused.flatMap(i=>i.paths).sort()).toEqual([git,unknown,busy,recent].sort());
  finished.delete(sessions[1]!);
  const result=await cleaner.apply(preview.id,preview.items.map(i=>i.id),'owner');
  expect(result.items.find(i=>i.paths[0]===good)?.status).toBe('removed');
  expect(result.items.find(i=>i.paths[0]===late)?.status).toBe('skipped');
 }finally{await rm(home,{recursive:true,force:true});}
});

it('allocates and cleans restricted scratch only inside the built-in workspace',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'aos-s-'))),now=Date.now();
 try{
  const workspace=join(home,'native-workspace');await mkdir(workspace);
  const id=randomUUID();
  expect(await workspaceConversationScratch(home,home,id)).toBeUndefined();
  const path=await workspaceConversationScratch(home,workspace,id);
  expect(path).toBe(join(workspace,'.s',(await conversationScratch(home,id)).split('/').at(-1)!));
  const cleaner=new StorageCleaner({home,leader:()=>true,now:()=>now,openPaths:async()=>[],scratchFinished:async()=>now-25*3_600_000});
  const dry=await cleaner.manual('owner',['scratch'],true);expect(dry.preview.items.map(i=>i.paths[0])).toContain(path);
  const result=await cleaner.manual('owner',['scratch']);expect(result.entry?.items.map(i=>i.status)).toEqual(['removed','removed']);
 }finally{await rm(home,{recursive:true,force:true});}
});
