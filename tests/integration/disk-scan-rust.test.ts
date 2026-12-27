import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {chmod,link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it,vi} from 'vitest';
import {DiskScan,type DiskScanOptions} from '../../apps/control/src/disk-scan.ts';
import {DiskScanDiagnostics,diskScanSetting,readDiskScanImpl} from '../../apps/control/src/disk-scan-setting.ts';
import {diskScanBinary,type DiskScanFailure} from '../../apps/control/src/disk-scan-native.ts';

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
 return new DiskScan(root,{protectedRoots:[join(root,'private'),join(root,'nested/more/deep/private')],listDepth:2,threads:2,impl:'ts',...options});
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
it('defaults to Rust without writing the store; a saved TS remains TS across generations',async()=>{
 const values=new Map<string,string>();const store={get:async(key:string)=>values.get(key),set:vi.fn(async(key:string,value:string)=>{values.set(key,value);})};
 const setting=diskScanSetting(store);
 const readOld=async()=>(await store.get('impl-disk-scan'))==='rust'?'rust':'ts';
 expect(await setting.read()).toBe('rust');expect(await readOld()).toBe('ts');expect(store.set).not.toHaveBeenCalled();
 await setting.write('ts');expect(await readDiskScanImpl(store)).toBe('ts');expect(await readOld()).toBe('ts');
 const warn=vi.fn(),rs=scan({impl:await readDiskScanImpl(store),binary:join(temp,'missing'),onFallback:warn});
 await rs.finished;expect(rs.state).toBe('done');expect(warn).not.toHaveBeenCalled();
 await setting.write('rust');expect(await setting.read()).toBe('rust');expect(await readOld()).toBe('rust');
});

const failures:[string,DiskScanFailure,string|null,number?][]=[
 ['missing','missing',null],['not executable','not-executable','',0o600],
 ['bad schema','malformed',`echo '{"type":"listed"}'`],['bad JSON after valid prefix','malformed',`PREFIX; echo 'bad'`],
 ['no terminal record','malformed','PREFIX'],['nonzero exit after valid prefix','crashed',`PREFIX; echo '{"type":"end","status":"done"}'; exit 2`],
 ['inactivity after valid prefix','timeout','PREFIX; exec /bin/sleep 5'],
];
it.each(failures)('restarts once in TS with a clean tree: %s',async(name,reason,code,mode)=>{
 const expected=scan();await expected.finished;
 const record=JSON.stringify({type:'listed',node:root,denied:false,entries:3,bytes:99,fileCount:1,dirs:[],files:[],others:[],mounts:[],hard:[],big:[],otherFiles:{count:0,bytes:0}});
 const binary=join(temp,'fake-'+name);if(code!==null)await writeFile(binary,'#!/bin/sh\n'+code.replace('PREFIX',`echo '${record}'`)+'\n',{mode:mode??0o700});
 const onFallback=vi.fn();
 const rs=scan({impl:undefined,binary,onFallback,nativeIdleMs:250,timeMs:10_000});const id=rs.id;
 await rs.finished;expect(rs.id).toBe(id);expect(rs.state).toBe('done');expect(stable(rs,root)).toEqual(stable(expected,root));
 expect(onFallback).toHaveBeenCalledExactlyOnceWith(reason);
},15_000);

it('reports each runtime reason but logs at most once per generation',async()=>{
 const warn=vi.fn(),diagnostics=new DiskScanDiagnostics(warn),store={get:async()=>undefined,set:async()=>{}};
 const executable=join(temp,'executable');await writeFile(executable,'#!/bin/sh\n',{mode:0o700});
 diagnostics.fallback('timeout');expect(await diagnostics.status(store,executable)).toMatchObject({warning:true,summary:expect.stringContaining('시간 초과')});
 diagnostics.fallback('crashed');expect(await diagnostics.status(store,executable)).toMatchObject({warning:true,summary:expect.stringContaining('비정상 종료')});
 expect(await diskScanSetting(store,diagnostics).detail()).toContain('Rust → TS:');
 expect(warn).toHaveBeenCalledTimes(1);
 diagnostics.success();expect(await diagnostics.status(store,executable)).toMatchObject({warning:false,summary:'Rust 사용 가능'});
});
