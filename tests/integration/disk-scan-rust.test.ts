import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {chmod,link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {DiskScan,type DiskScanOptions} from '../../apps/control/src/disk-scan.ts';
import {diskScanBinary} from '../../apps/control/src/disk-scan-native.ts';

let temp:string,root:string;
beforeAll(async()=>{
 temp=await realpath(await mkdtemp(join(tmpdir(),'fake-disk-native-')));root=join(temp,'tree');
 for(const p of ['nested/more/deep/private','locked','listed','private'])await mkdir(join(root,p),{recursive:true});
 await writeFile(join(temp,'outside'),Buffer.alloc(123456));await symlink(temp,join(root,'loop'));await symlink(join(temp,'outside'),join(root,'link'));
 for(const dir of ['nested/more/deep/private','private','locked'])await writeFile(join(root,dir,'quiet.bin'),Buffer.alloc(1300000));
 await chmod(join(root,'locked'),0);
 for(const name of ['한글☃','q"\\tab\tline\n','x'.repeat(240)])await writeFile(join(root,'listed',name),Buffer.alloc(4800));
 await link(join(root,'listed','한글☃'),join(root,'listed','hard'));
 for(let i=0;i<407;i++)await writeFile(join(root,'listed','f'+i),'fake');
 for(const parent of ['listed','nested/more/deep'])await writeFile(join(root,parent,'large.bin'),Buffer.alloc(1200000));
});
afterAll(async()=>{await chmod(join(root,'locked'),0o700);await rm(temp,{recursive:true,force:true});});
function scan(options:Partial<DiskScanOptions>={}){
 return new DiskScan(root,{protectedRoots:[join(root,'private'),join(root,'nested/more/deep/private')],listDepth:2,threads:2,...options});
}
const stable=(s:DiskScan,path:string)=>{const {id,startedAt,elapsedMs,...tree}=s.snapshot(path);return tree;};
// A missing TS worker makes accidental fallback a test failure rather than a false differential pass.
const native={impl:'rust',workerUrl:new URL('./missing-fake-worker.ts',import.meta.url)} as const;
describe.skipIf(!existsSync(diskScanBinary))('native disk scanner (build with scripts/build-disk-scan.sh)',()=>{
 it('matches the TS tree, not just the root byte count',async()=>{
  const ts=scan(),rs=scan(native);await Promise.all([ts.finished,rs.finished]);
  expect(rs.state).toBe('done');expect(rs.totals.denied).toBe(1);
  for(const path of ['', 'locked','listed','nested','nested/more'])expect(stable(rs,join(root,path))).toEqual(stable(ts,join(root,path)));
  expect(()=>rs.snapshot(join(root,'private'))).toThrow(/보호/);
  expect(rs.snapshot().bigFiles.map(i=>i.path)).toEqual([join(root,'listed/large.bin'),join(root,'nested/more/deep/large.bin')]);
 });
 it('counts exactly the same allocated bytes and entries with 1 through 8 threads',async()=>{
  const ts=scan();await ts.finished;
  for(let threads=1;threads<=8;threads++){const rs=scan({...native,threads});await rs.finished;expect(rs.state).toBe('done');expect(rs.totals).toEqual(ts.totals);}
 });
 it('bounds native items, preserves cancellation, and observes the scan deadline',async()=>{
  const limited=scan({...native,maxEntries:19});await limited.finished;expect(limited.state).toBe('limited');expect(limited.totals.entries).toBe(19);
  const timed=scan({...native,timeMs:1});await timed.finished;expect(timed.state).toBe('limited');
  const cancelled=scan(native);cancelled.stop('cancelled');await cancelled.finished;expect(cancelled.state).toBe('cancelled');
 });
 it('standalone binary stops on stdin EOF, SIGTERM, and its own deadline',async()=>{
  for(const mode of ['eof','signal','timeout']){
   const p=spawn(diskScanBinary,['--root',root,'--threads','1','--max-seconds',mode==='timeout'?'0':'300']);
   let text='';p.stdout.on('data',d=>{text+=d;});const closed=once(p,'close');
   if(mode==='signal')p.kill('SIGTERM');if(mode==='eof')p.stdin.end();
   const [code,signal]=await closed;if(mode==='signal')expect(signal).toBe('SIGTERM');else{expect(code).toBe(0);expect(JSON.parse(text.trimEnd().split('\n').at(-1)!)).toEqual({type:'end',status:mode==='eof'?'cancelled':'time'});}
  }
 });
});
it('restarts in TS with a clean tree on ENOENT, invalid records, truncation or nonzero exit; logs only once',async()=>{
 const expected=scan();await expected.finished;const warn=vi.fn();
 const record=JSON.stringify({type:'listed',node:root,denied:false,entries:3,bytes:99,fileCount:1,dirs:[],files:[],others:[],mounts:[],hard:[],big:[],otherFiles:{count:0,bytes:0}});
 for(const [i,code] of [null,`echo '{"type":"listed"}'`, `echo '${record}'; echo 'bad'`, `echo '${record}'`, `echo '${record}'; echo '{"type":"end","status":"done"}'; exit 2`].entries()){
  const binary=join(temp,'fake-helper-'+i);if(code!==null){await writeFile(binary,'#!/bin/sh\n'+code+'\n',{mode:0o700});}
  const rs=scan({impl:'rust',binary,onFallback:warn});await rs.finished;expect(rs.state).toBe('done');expect(stable(rs,root)).toEqual(stable(expected,root));
 }
 expect(warn).toHaveBeenCalledTimes(1);
},60_000);
