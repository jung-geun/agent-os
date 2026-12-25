import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {lstat,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {afterEach,beforeEach,expect,it} from 'vitest';
import {PACKAGE_NAME} from '@agent-os/contracts/npm-package';
import {releaseRetentionPlan,releasePrefix,releaseRoot,readState,switchCurrent,writeState,writeUpdateSettings} from '../../scripts/agentos-cli/package-release.ts';
import {StorageCleaner} from '../../apps/control/src/storage-clean.ts';

let home:string;
const versions=['1.0.0','1.1.0','1.2.0','1.3.0'];
beforeEach(async()=>{
 home=await realpath(await mkdtemp(join(tmpdir(),'aos-r-')));
 for(const version of versions){
  const root=releaseRoot(home,version,PACKAGE_NAME);await mkdir(root,{recursive:true});
  await writeFile(join(root,'package.json'),JSON.stringify({version,name:PACKAGE_NAME}));await writeFile(join(root,'manifest.json'),'{}');
 }
 await switchCurrent(home,'1.3.0',PACKAGE_NAME);
 await writeState(home,{...await readState(home),retentionKeep:3,successfulRuns:['1.3.0','1.2.0','1.1.0']});
});
afterEach(async()=>{await rm(home,{recursive:true,force:true});});

it('honors the owner over prior CLI state and does not follow symlinked releases',async()=>{
 await writeUpdateSettings(home,{keepReleases:2});await symlink(releasePrefix(home,'1.2.0'),releasePrefix(home,'2.0.0'));
 const rows=await releaseRetentionPlan(home,{use:prefix=>prefix.endsWith('/1.0.0')});
 expect(rows.filter(row=>!row.reason).map(row=>row.version)).toEqual(['1.1.0']);
 expect(rows.find(row=>row.version==='1.2.0')?.reason).toContain('롤백');
 expect(rows.find(row=>row.version==='1.3.0')?.reason).toContain('현재');
 expect(rows.find(row=>row.version==='1.0.0')?.reason).toContain('프로세스');
 expect(rows.some(row=>row.version==='2.0.0')).toBe(false);
});

it('pins live argv and rechecks process use before cleaner removal',async()=>{
 const old=releasePrefix(home,'1.0.0');let open:string[]=[];
 const cleaner=new StorageCleaner({home,leader:()=>true,openPaths:async()=>open});
 const script=join(old,'keep.cjs');await writeFile(script,"process.stdout.write('ok');setInterval(()=>{},1000);");
 const preview=await cleaner.preview(['releases']);expect(preview.items.map(i=>i.label)).toEqual(['1.0.0']);
 const child=spawn(process.execPath,[script],{cwd:home,stdio:['ignore','pipe','ignore']});
 const exited=once(child,'exit');
 try{
  await once(child.stdout,'data');
  const result=await cleaner.apply(preview.id,preview.items.map(i=>i.id),'owner');
  expect(result.items[0]?.status).toBe('skipped');expect(await lstat(old)).toBeDefined();
 }finally{child.kill();await exited;}
 const recheck=await cleaner.preview(['releases']);open=[join(old,'opened')];
 expect((await cleaner.apply(recheck.id,recheck.items.map(i=>i.id),'owner')).items[0]?.status).toBe('skipped');
 open=[];expect((await cleaner.manual('owner',['releases'])).entry?.items[0]?.status).toBe('removed');
});
