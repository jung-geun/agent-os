import {afterEach, expect, test, vi} from 'vitest';
import {mkdtemp, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {journalWake} from './journal-wake.ts';

const roots:string[]=[];
const handles:Array<{close():void}>=[];
afterEach(async()=>{
 for(const handle of handles.splice(0))handle.close();
 vi.useRealTimers();
 await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));
});
async function fixture(check:()=>Promise<boolean>){
 const root=await mkdtemp(join(tmpdir(),'tarsus-runner-wake-'));roots.push(root);
 const handle=await journalWake(root,check);handles.push(handle);
 return {root,...handle};
}

test('backs off active retries, stays quiet when idle and stops on close', async()=>{
 vi.useFakeTimers();
 const check=vi.fn<()=>Promise<boolean>>().mockResolvedValue(true);
 const handle=await fixture(check);
 await vi.advanceTimersByTimeAsync(50+100+200+400+800+1000);
 expect(check).toHaveBeenCalledTimes(6);
 check.mockResolvedValue(false);
 await vi.advanceTimersByTimeAsync(1000+4999);
 expect(check).toHaveBeenCalledTimes(7);
 handle.close();
 await vi.advanceTimersByTimeAsync(10000);
 expect(check).toHaveBeenCalledTimes(7);
});

test('wakes on atomic journal replacement without waiting for the idle retry',async()=>{
 const check=vi.fn(async()=>false);
 const {root}=await fixture(check);
 await vi.waitFor(()=>expect(check).toHaveBeenCalledTimes(1));
 const dest=join(root,'runner','runs','aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
 await writeFile(dest+'.tmp','{}');
 await rename(dest+'.tmp',dest);
 await vi.waitFor(()=>expect(check).toHaveBeenCalledTimes(2));
});

test('coalesces notifications received during a check without dropping them',async()=>{
 vi.useFakeTimers();
 const gate=Promise.withResolvers<boolean>();
 const check=vi.fn(()=>gate.promise);
 const handle=await fixture(check);
 await vi.advanceTimersByTimeAsync(50);
 handle.wake();handle.wake();
 await vi.advanceTimersByTimeAsync(1000);
 expect(check).toHaveBeenCalledTimes(1);
 gate.resolve(false);
 await vi.advanceTimersByTimeAsync(50);
 expect(check).toHaveBeenCalledTimes(2);
});

test('committed journal updates release waiters, and abort releases pending waiters',async()=>{
 const {JournalStore}=await import('./storage.ts');
 const {root}=await fixture(async()=>false);
 const journal={ready:false};
 const store=new JournalStore(join(root,'journal.json'),journal as unknown as ConstructorParameters<typeof JournalStore>[1]);
 const controller=new AbortController();
 const waiting=store.waitFor(()=>journal.ready,controller.signal);
 const write=store.update(()=>{journal.ready=true;});
 await waiting;
 expect(JSON.parse(await (await import('node:fs/promises')).readFile(store.path,'utf8'))).toEqual({ready:true});
 await write;
 const pending=expect(store.waitFor(()=>false,controller.signal)).rejects.toThrow('cancelled');
 controller.abort(new Error('cancelled'));
 await pending;
});
