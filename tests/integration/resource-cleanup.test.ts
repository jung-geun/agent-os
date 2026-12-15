import{test,beforeAll,afterAll}from'vitest';
import assert from'node:assert/strict';
import{mkdtemp,mkdir,realpath,rm,symlink,writeFile,readFile,link,lstat,rename,chmod,open,copyFile}from'node:fs/promises';
import{homedir,tmpdir}from'node:os';
import{join}from'node:path';
import{previewDiskCleanup,applyDiskCleanup,cleanupCustodyRecord}from'../../apps/control/src/system-memory-cleanup.ts';
import{reportCleanupReceipt}from'../../scripts/clean-resources.ts';
import{execFile,spawn,type ChildProcess}from'node:child_process';
import{promisify}from'node:util';
import{fileURLToPath}from'node:url';
import type{Writable,Readable}from'node:stream';
let nativeDirectory:string|undefined,nativeBinary:string,barrierBinary:string,custodyBinary:string;
beforeAll(async()=>{
 if(process.platform!=='darwin')return;
 nativeDirectory=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-native-')));nativeBinary=join(nativeDirectory,'cleanup');barrierBinary=join(nativeDirectory,'cleanup-race');custodyBinary=join(nativeDirectory,'cleanup-custody');
 const manifest=fileURLToPath(new URL('../../infra/host-tools/Cargo.toml',import.meta.url));
 // Same offline, locked, dependency-free build as the release; the barrier features replace the old C test macros.
 for(const [binary,features]of [[nativeBinary,[]],[barrierBinary,['test-barrier']],[custodyBinary,['test-barrier','test-after-rename']]]as const){
  const target=join(nativeDirectory,'target-'+binary.split('/').pop());
  await promisify(execFile)('cargo',['build','--release','--locked','--offline','--manifest-path',manifest,'--target-dir',target,'-p','cache-cleanup',...features.length?['--features',features.join(',')]:[]],{cwd:fileURLToPath(new URL('../../infra/host-tools/',import.meta.url)),timeout:240_000,env:{...process.env,PATH:`${join(homedir(),'.cargo','bin')}:${process.env.PATH??'/usr/bin:/bin'}`}});
  await copyFile(join(target,'release','cache-cleanup'),binary);await chmod(binary,0o700);
 }
},300_000);
afterAll(async()=>{if(nativeDirectory)await rm(nativeDirectory,{recursive:true});});

test('cleanup refuses absent cache namespaces instead of widening to user data or pnpm stores',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-')));
 try{
  await mkdir(join(home,'Library/pnpm/store/v10'),{recursive:true});await mkdir(join(home,'Documents'));await writeFile(join(home,'Documents','keep.txt'),'user-data');
  await assert.rejects(()=>previewDiskCleanup({hostHome:home,checkWork:async()=>{}}),/No eligible npm content-cache/);
  assert.equal(await readFile(join(home,'Documents','keep.txt'),'utf8'),'user-data');
 }finally{await rm(home,{recursive:true});}
});

test('cleanup refuses symlinked cache ancestors without following them',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-'))),foreign=await realpath(await mkdtemp(join(tmpdir(),'agentos-retained-')));
 try{
  await writeFile(join(foreign,'keep.txt'),'retained');await mkdir(join(foreign,'v10'));await symlink(foreign,join(home,'.npm'));await mkdir(join(home,'Library/pnpm'),{recursive:true});await symlink(foreign,join(home,'Library/pnpm/store'));
  await assert.rejects(()=>previewDiskCleanup({hostHome:home,checkWork:async()=>{}}),/canonical/);
  assert.equal(await readFile(join(foreign,'keep.txt'),'utf8'),'retained');
 }finally{await rm(home,{recursive:true});await rm(foreign,{recursive:true});}
});

test.skipIf(process.platform!=='darwin')('finite cleanup preview excludes user data, backups, symlinks, hard links and recent content',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-'))),now=Date.now()+48*60*60*1000,checkWork=async()=>{};
 const root=join(home,'.npm/_cacache/content-v2/sha512/aa/bb'),eligible=join(root,'c'.repeat(124)),linked=join(root,'d'.repeat(124)),foreign=join(home,'backup.tar');
 try{
  await mkdir(root,{recursive:true});await writeFile(eligible,'regenerable-cache');await writeFile(linked,'linked-content');await link(linked,join(home,'installed-dependency'));await writeFile(foreign,'backup');await symlink(foreign,join(root,'e'.repeat(124)));await writeFile(join(root,'not-a-content-key'),'retained');
  const recent=await previewDiskCleanup({hostHome:home,checkWork});assert.equal(recent.preview.selectedFiles,0);
  const plan=await previewDiskCleanup({hostHome:home,checkWork,now});assert.equal(plan.preview.selectedFiles,1);assert.equal(plan.files[0]?.path,eligible);assert.equal(plan.preview.selectedBytes,(await lstat(eligible)).blocks*512);
  const result=await applyDiskCleanup(plan,{checkWork,now,nativeBinary});assert.equal(result.removedFiles,1);assert.equal(result.failedFiles,0);assert.equal(result.removedAllocatedBytes,plan.preview.selectedBytes);
  assert.equal(await readFile(foreign,'utf8'),'backup');assert.equal(await readFile(linked,'utf8'),'linked-content');assert.equal(await readFile(join(root,'not-a-content-key'),'utf8'),'retained');
  assert.ok(result.note.includes('not a freed-space guarantee'));
 }finally{await rm(home,{recursive:true});}
});

test.skipIf(process.platform!=='darwin')('cleanup skips changed preview entries and never selects new files on apply',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-'))),now=Date.now()+48*60*60*1000,checkWork=async()=>{};
 const root=join(home,'.npm/_cacache/content-v2/sha512/aa/bb'),selected=join(root,'a'.repeat(124)),newFile=join(root,'b'.repeat(124));
 try{
  await mkdir(root,{recursive:true});await writeFile(selected,'old');const plan=await previewDiskCleanup({hostHome:home,checkWork,now});
  await writeFile(selected,'changed-content');await writeFile(newFile,'new');
  const result=await applyDiskCleanup(plan,{checkWork,now,nativeBinary});assert.equal(result.removedFiles,0);assert.equal(result.skippedFiles,1);assert.equal(await readFile(selected,'utf8'),'changed-content');assert.equal(await readFile(newFile,'utf8'),'new');
  await assert.rejects(()=>applyDiskCleanup(plan,{checkWork,now:now+60_001}),/expired/);
  await assert.rejects(()=>applyDiskCleanup(plan,{checkWork:async()=>{throw Error('active package-manager');},now}),/active package-manager/);
 }finally{await rm(home,{recursive:true});}
});

test('cleanup refuses replaced cache ancestors without touching the foreign tree',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-'))),foreign=await realpath(await mkdtemp(join(tmpdir(),'agentos-retained-'))),now=Date.now()+48*60*60*1000,checkWork=async()=>{};
 try{
  const relative='.npm/_cacache/content-v2/sha512/aa/bb',name='f'.repeat(124);await mkdir(join(home,relative),{recursive:true});await writeFile(join(home,relative,name),'cache');
  const plan=await previewDiskCleanup({hostHome:home,checkWork,now});await mkdir(join(foreign,'aa/bb'),{recursive:true});await writeFile(join(foreign,'aa/bb',name),'foreign-backup');
  await rm(join(home,'.npm/_cacache/content-v2/sha512'),{recursive:true});await symlink(foreign,join(home,'.npm/_cacache/content-v2/sha512'));
  await assert.rejects(()=>applyDiskCleanup(plan,{checkWork,now}),/canonical/);assert.equal(await readFile(join(foreign,'aa/bb',name),'utf8'),'foreign-backup');
 }finally{await rm(home,{recursive:true});await rm(foreign,{recursive:true});}
});

test('CLI preserves JSON receipts and returns nonzero for failed, uncertain or incomplete outcomes',()=>{
 for(const state of ['failed','uncertain','declined','running']){
  const receipt={mode:'apply',operation:{state}},output:string[]=[];
  assert.equal(reportCleanupReceipt(receipt,text=>output.push(text)),1);
  assert.deepEqual(JSON.parse(output[0]!),receipt);
 }
 for(const receipt of [{mode:'dry-run'},{mode:'apply',state:'no_candidates'},{mode:'apply',operation:{state:'completed'}}]){
  const output:string[]=[];assert.equal(reportCleanupReceipt(receipt,text=>output.push(text)),0);assert.deepEqual(JSON.parse(output[0]!),receipt);
 }
 assert.equal(reportCleanupReceipt({mode:'apply',operation:null},()=>{}),1);
});

test.skipIf(process.platform!=='darwin')('native atomic custody preserves a replacement injected after stat and before deletion',async()=>{
 for(const replacement of ['file','symlink']){
  const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-race-'))),root=join(home,'.npm/_cacache/content-v2/sha512'),selected=join(root,'aa/bb','a'.repeat(124)),saved=join(home,'original-cache'),foreign=join(home,'foreign-backup');
  let child:ChildProcess|undefined;
  try{
   await mkdir(join(root,'aa/bb'),{recursive:true});await writeFile(selected,'approved-cache');await writeFile(foreign,'foreign-data');
   const plan=await previewDiskCleanup({hostHome:home,checkWork:async()=>{},now:Date.now()+48*60*60*1000}),file=plan.files[0]!;
   child=spawn(barrierBinary,[root,String(plan.rootIdentity.dev),String(plan.rootIdentity.ino),'a'.repeat(32)],{stdio:['pipe','pipe','pipe','pipe','pipe'],timeout:5000});
   const checked=Promise.withResolvers<void>(),closed=Promise.withResolvers<number|null>();let stdout='';
   (child.stdio[4]as Readable).once('data',()=>checked.resolve());child.stdout!.on('data',chunk=>{stdout+=String(chunk);});child.once('error',error=>{checked.reject(error);closed.reject(error);});child.once('close',code=>{checked.reject(Error('Native helper closed before the race barrier'));closed.resolve(code);});
   child.stdin!.end(`aa/bb/${'a'.repeat(124)}\t${file.dev}\t${file.ino}\t${file.size}\t${file.mtimeMs}\t${file.ctimeMs}\t${file.allocatedBytes}\n`);
   await checked.promise;
   await rename(selected,saved);if(replacement==='file')await writeFile(selected,'replacement-user-data');else await symlink(foreign,selected);
   (child.stdio[3]as Writable).end('x');
   assert.equal(await closed.promise,0);
   assert.equal(JSON.parse(stdout).removedFiles,0);assert.equal(JSON.parse(stdout).skippedFiles,1);
   assert.equal(await readFile(saved,'utf8'),'approved-cache');assert.equal(await readFile(foreign,'utf8'),'foreign-data');assert.equal(await readFile(selected,'utf8'),replacement==='file'?'replacement-user-data':'foreign-data');
  }finally{child?.kill('SIGKILL');await rm(home,{recursive:true});}
 }
});

test('missing secure helper fails closed without a pathname-unlink fallback',async()=>{
 const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-missing-native-'))),root=join(home,'.npm/_cacache/content-v2/sha512/aa/bb'),selected=join(root,'a'.repeat(124));
 try{
  await mkdir(root,{recursive:true});await writeFile(selected,'retained-cache');
  const now=Date.now()+48*60*60*1000,checkWork=async()=>{},plan=await previewDiskCleanup({hostHome:home,checkWork,now});
  await assert.rejects(()=>applyDiskCleanup(plan,{checkWork,now,nativeBinary:join(home,'not-built')}),/No pathname-deletion fallback/);
  assert.equal(await readFile(selected,'utf8'),'retained-cache');
 }finally{await rm(home,{recursive:true});}
});

test.skipIf(process.platform!=='darwin')('prewritten custody mapping recovers exact names after restore conflict or helper death',async()=>{
 for(const outcome of ['conflict','crash']){
  const home=await realpath(await mkdtemp(join(tmpdir(),'agentos-cleanup-custody-'))),root=join(home,'.npm/_cacache/content-v2/sha512'),relative='aa/bb/'+'a'.repeat(124),selected=join(root,relative),saved=join(home,'approved-cache-saved'),recordPath=join(home,'custody.json');
  let child:ChildProcess|undefined;
  try{
   await mkdir(join(root,'aa/bb'),{recursive:true});await writeFile(selected,'approved-cache');
   const plan=await previewDiskCleanup({hostHome:home,checkWork:async()=>{},now:Date.now()+48*60*60*1000}),file=plan.files[0]!,record=cleanupCustodyRecord(plan,crypto.randomUUID());
   const persisted=await open(recordPath,'wx',0o600);try{await persisted.writeFile(JSON.stringify(record));await persisted.sync();}finally{await persisted.close();}
   child=spawn(custodyBinary,[root,String(plan.rootIdentity.dev),String(plan.rootIdentity.ino),plan.preview.id.replaceAll('-','')],{stdio:['pipe','pipe','pipe','pipe','pipe'],timeout:5000});
   const checked=Promise.withResolvers<void>(),held=Promise.withResolvers<void>(),closed=Promise.withResolvers<{code:number|null;signal:NodeJS.Signals|null}>();let stdout='',phase='';
   (child.stdio[4]as Readable).on('data',chunk=>{phase+=String(chunk);if(phase.includes('validated\n'))checked.resolve();if(phase.includes('custody\n'))held.resolve();});
   child.stdout!.on('data',chunk=>{stdout+=String(chunk);});
   child.once('error',error=>{checked.reject(error);held.reject(error);closed.reject(error);});
   child.once('close',(code,signal)=>{checked.reject(Error('Helper closed before validation'));held.reject(Error('Helper closed before custody'));closed.resolve({code,signal});});
   child.stdin!.end(`${relative}\t${file.dev}\t${file.ino}\t${file.size}\t${file.mtimeMs}\t${file.ctimeMs}\t${file.allocatedBytes}\n`);
   await checked.promise;
   if(outcome==='conflict'){await rename(selected,saved);await writeFile(selected,'replacement-user-data');}
   (child.stdio[3]as Writable).write('x');await held.promise;
   if(outcome==='conflict'){await writeFile(selected,'concurrent-new-user-data');(child.stdio[3]as Writable).end('x');}
   else child.kill('SIGKILL');
   const settlement=await closed.promise,recovered=JSON.parse(await readFile(recordPath,'utf8'));
   assert.equal(recovered.quarantinePath,join(root,'.agentos-cleanup-'+plan.preview.id.replaceAll('-','')));assert.equal(recovered.entries[0].originalRelativePath,relative);assert.equal(recovered.entries[0].entry,'entry-1');
   assert.equal(await readFile(join(recovered.quarantinePath,recovered.entries[0].entry),'utf8'),outcome==='conflict'?'replacement-user-data':'approved-cache');
   if(outcome==='conflict'){assert.equal(settlement.code,0);const receipt=JSON.parse(stdout);assert.equal(receipt.failedFiles,1);assert.equal(receipt.retainedFiles,1);assert.deepEqual(receipt.retainedEntries,[1]);assert.equal(receipt.quarantineName,record.quarantineName);assert.equal(await readFile(selected,'utf8'),'concurrent-new-user-data');assert.equal(await readFile(saved,'utf8'),'approved-cache');}
   else{assert.equal(settlement.signal,'SIGKILL');assert.equal(stdout,'');}
  }finally{child?.kill('SIGKILL');await rm(home,{recursive:true});}
 }
});
