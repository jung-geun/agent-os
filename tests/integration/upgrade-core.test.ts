import {chmod,lstat,mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {UpgradeFile} from '@agent-os/contracts/upgrade';
import {applyUpgrade,freezeStage,manifestOf,planUpgrade,prepareCandidate,readJournal,readMarker,rebaseCandidate,restoreUpgrade,revertUpgrade,scanTree,syncCandidate,verifyStage,writeUpgrade,type UpgradeRuntime} from '../../apps/control/src/upgrade-core.ts';

const write=async(root:string,path:string,text:string,mode=0o644)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);await chmod(join(root,path),mode);};
const read=(root:string,path:string)=>readFile(join(root,path),'utf8');
const exists=async(root:string,path:string)=>(await lstat(join(root,path)).catch(()=>undefined))!==undefined;

/** A small AgentOS-shaped tree: editable source, a migration, build configuration, dependencies, build output and hidden files. */
async function liveTree(root:string){
 await write(root,'apps/control/src/a.ts','export const a=1;\n');
 await write(root,'apps/web/src/b.tsx','export const b=<div/>;\n');
 await write(root,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');
 await write(root,'packages/db/migrations/0002_two.sql','CREATE TABLE two(id int);\n');
 await write(root,'scripts/run.sh','#!/bin/sh\necho run\n',0o755);
 await write(root,'tests/integration/a.test.ts','// test\n');
 await write(root,'README.md','# AgentOS\n');
 await write(root,'package.json','{"name":"agent-os"}\n');
 await write(root,'tsconfig.json','{}\n');
 await write(root,'node_modules/dep/index.js','module.exports=1;\n');
 await write(root,'apps/web/node_modules/webdep/index.js','module.exports=2;\n');
 await write(root,'apps/web/dist/index.html','<html/>');
 await write(root,'apps/control/src/.scratch.ts','hidden');
 await write(root,'.git/config','[core]');
}

class FakeRuntime implements UpgradeRuntime {
 calls:string[]=[];failAt=new Map<string,number>();count=new Map<string,number>();
 constructor(readonly onCall?:(name:string)=>Promise<void>){}
 /** `failure('build',2)` makes only the second build fail. */
 failure(name:string,nth=1){this.failAt.set(name,nth);return this;}
 private async call(name:string){
  this.calls.push(name);const n=(this.count.get(name)??0)+1;this.count.set(name,n);
  await this.onCall?.(name);
  if(this.failAt.get(name)===n)throw new Error(name+' failed');
 }
 async backup(){await this.call('backup');return '/backups/one';}
 stop(){return this.call('stop');}
 verify(){return this.call('verify');}
 build(){return this.call('build');}
 start(){return this.call('start');}
 health(){return this.call('health');}
}

describe('AgentOS candidate copy and upgrade plan',()=>{
 let base:string,live:string,candidate:string,dir:string;
 beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-upgrade-'));live=join(base,'live');candidate=join(base,'next');dir=join(base,'run');await mkdir(dir);await liveTree(live);},30000);
 afterEach(()=>rm(base,{recursive:true,force:true}));
 const ready=async()=>{await prepareCandidate(live,candidate);};
 const proposeAll=async()=>{const plan=await planUpgrade(live,candidate);await mkdir(join(dir,'stage'),{recursive:true});await freezeStage(candidate,join(dir,'stage'),plan.files);return plan;};

 it('copies the editable source and build configuration, skips build output and hidden files, and clones the dependencies',async()=>{
  const {files}=await prepareCandidate(live,candidate);
  expect(files).toBeGreaterThan(5);
  expect(await read(candidate,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  expect((await stat(join(candidate,'scripts/run.sh'))).mode&0o111).not.toBe(0);
  expect(await exists(candidate,'apps/web/dist/index.html')).toBe(false);
  expect(await exists(candidate,'apps/control/src/.scratch.ts')).toBe(false);
  expect(await exists(candidate,'.git/config')).toBe(false);
  expect(await read(candidate,'node_modules/dep/index.js')).toBe('module.exports=1;\n');
  expect(await read(candidate,'apps/web/node_modules/webdep/index.js')).toBe('module.exports=2;\n');
  // The clone is the candidate's own: writing to it never reaches the live dependencies.
  await write(candidate,'node_modules/dep/index.js','changed');
  expect(await read(live,'node_modules/dep/index.js')).toBe('module.exports=1;\n');
  expect(Object.keys((await readMarker(candidate)).base)).toContain('apps/control/src/a.ts');
  expect((await planUpgrade(live,candidate)).files).toEqual([]);
 });

 it('refuses an existing copy unless asked to start again, and only ever deletes a real candidate',async()=>{
  await ready();
  await write(candidate,'apps/control/src/a.ts','edited');
  await expect(prepareCandidate(live,candidate)).rejects.toMatchObject({status:409});
  await prepareCandidate(live,candidate,true);
  expect(await read(candidate,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  const notACandidate=join(base,'mine');await write(notACandidate,'precious.txt','keep');
  await expect(prepareCandidate(live,notACandidate,true)).rejects.toMatchObject({status:409});
  expect(await read(notACandidate,'precious.txt')).toBe('keep');
 });

 it('lists created, modified and deleted files with their line counts, ignoring a lost executable bit',async()=>{
  await ready();
  await write(candidate,'apps/control/src/a.ts','export const a=2;\nexport const c=3;\n');
  await write(candidate,'apps/control/src/new.ts','one\ntwo\n');
  await rm(join(candidate,'tests/integration/a.test.ts'));
  await write(candidate,'scripts/run.sh','#!/bin/sh\necho run\n',0o644);
  const plan=await planUpgrade(live,candidate);
  expect(plan.problems).toEqual([]);expect(plan.conflicts).toEqual([]);
  expect(plan.files.map(({path,op,lines_added,lines_removed})=>({path,op,lines_added,lines_removed}))).toEqual([
   {path:'apps/control/src/a.ts',op:'modify',lines_added:2,lines_removed:1},
   {path:'apps/control/src/new.ts',op:'create',lines_added:2,lines_removed:0},
   {path:'tests/integration/a.test.ts',op:'delete',lines_added:0,lines_removed:1},
  ]);
  expect(plan.confirm).toBe(plan.manifestHash.slice(0,12));
  expect(plan.manifestHash).toBe(manifestOf(plan.files));
  await write(candidate,'apps/control/src/new.ts','one\ntwo\nthree\n');
  expect((await planUpgrade(live,candidate)).manifestHash).not.toBe(plan.manifestHash);
 });

 it('refuses what an upgrade must not change and says why, and lists the migration it adds',async()=>{
  await ready();
  await write(candidate,'package.json','{"name":"agent-os","dependencies":{"x":"1"}}\n');
  await write(candidate,'packages/db/migrations/0001_init.sql','CREATE TABLE changed(id int);\n');
  await write(candidate,'packages/db/migrations/0009_skips_ahead.sql','SELECT 1;\n');
  await write(candidate,'infra/agent.Dockerfile','FROM scratch\n');
  await write(candidate,'tsconfig.json','{"compilerOptions":{}}\n');
  const refused=Object.fromEntries((await planUpgrade(live,candidate)).problems.map(item=>[item.path,item.reason]));
  expect(refused['package.json']).toMatch(/outside the editable allowlist/);
  expect(refused['tsconfig.json']).toMatch(/outside the editable allowlist/);
  expect(refused['packages/db/migrations/0001_init.sql']).toMatch(/immutable/);
  expect(refused['packages/db/migrations/0009_skips_ahead.sql']).toMatch(/next unused number 0003/);
  expect(refused['infra/agent.Dockerfile']).toMatch(/image build/);
  await rm(join(candidate,'package.json'));await write(candidate,'package.json','{"name":"agent-os"}\n');
  await write(candidate,'tsconfig.json','{}\n');await write(candidate,'infra/agent.Dockerfile','');await rm(join(candidate,'infra/agent.Dockerfile'));
  await write(candidate,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');await rm(join(candidate,'packages/db/migrations/0009_skips_ahead.sql'));
  await write(candidate,'packages/db/migrations/0003_three.sql','CREATE TABLE three(id int);\n');
  const plan=await planUpgrade(live,candidate);
  expect(plan.problems).toEqual([]);expect(plan.migrations).toEqual(['0003_three.sql']);
 });

 it('refuses a change the owner could not read in full: a binary file or a diff too long to show',async()=>{
  await ready();
  await writeFile(join(candidate,'apps/control/src/blob.ts'),Buffer.from([0,1,2,255,254]));
  await write(candidate,'apps/control/src/long.ts','x\n'.repeat(60_000));
  const reasons=Object.fromEntries((await planUpgrade(live,candidate)).problems.map(item=>[item.path,item.reason]));
  expect(reasons['apps/control/src/blob.ts']).toMatch(/not a text file/);
  expect(reasons['apps/control/src/long.ts']).toMatch(/too large to review/);
 });

 it('does not let a copy overwrite changes made to the running source since it was taken, and sync brings them in',async()=>{
  await ready();
  await write(candidate,'apps/control/src/a.ts','export const a="mine";\n');
  await write(candidate,'apps/web/src/b.tsx','export const b="agent";\n');
  // Live moves on: one file the agent did not touch, one it did.
  await write(live,'README.md','# AgentOS 2\n');
  await write(live,'apps/web/src/b.tsx','export const b="owner";\n');
  const stale=await planUpgrade(live,candidate);
  expect(stale.conflicts.sort()).toEqual(['README.md','apps/web/src/b.tsx']);
  const synced=await syncCandidate(live,candidate);
  expect(synced.updated).toEqual(['README.md']);expect(synced.conflicts).toEqual(['apps/web/src/b.tsx']);
  expect(await read(candidate,'README.md')).toBe('# AgentOS 2\n');
  expect(await read(candidate,'apps/web/src/b.tsx')).toBe('export const b="agent";\n');
  expect((await planUpgrade(live,candidate)).conflicts).toEqual(['apps/web/src/b.tsx']);
  // Resolving it by hand (taking live's version into the agent's merge) clears it.
  await write(candidate,'apps/web/src/b.tsx','export const b="owner+agent";\n');
  expect((await syncCandidate(live,candidate)).conflicts).toEqual(['apps/web/src/b.tsx']);
 });

 it('keeps what the owner approved: the stage is a frozen copy and a changed candidate or stage is caught',async()=>{
  await ready();
  await write(candidate,'apps/control/src/a.ts','export const a=2;\n');
  const plan=await proposeAll();
  // The agent keeps editing after proposing; the approved bytes do not move.
  await write(candidate,'apps/control/src/a.ts','export const a=999;\n');
  await verifyStage(join(dir,'stage'),plan.files);
  expect(await read(join(dir,'stage'),'apps/control/src/a.ts')).toBe('export const a=2;\n');
  await write(join(dir,'stage'),'apps/control/src/a.ts','tampered');
  await expect(verifyStage(join(dir,'stage'),plan.files)).rejects.toMatchObject({status:409});
  await write(candidate,'apps/control/src/a.ts','export const a=3;\n');
  await expect(freezeStage(candidate,join(dir,'frozen2'),plan.files)).rejects.toMatchObject({status:409});
 });

 describe('applying',()=>{
  const change=async()=>{
   await ready();
   await write(candidate,'apps/control/src/a.ts','export const a=2;\n');
   await write(candidate,'apps/new/deep/c.ts','export const c=1;\n');
   await rm(join(candidate,'tests/integration/a.test.ts'));
   await write(candidate,'scripts/run.sh','#!/bin/sh\necho changed\n',0o644);
   return proposeAll();
  };
  const run=async(runtime:FakeRuntime,files:readonly UpgradeFile[])=>{
   const steps:string[]=[];
   const outcome=await applyUpgrade({live,dir,files,runtime,progress:async(name,state)=>{steps.push(name+':'+state);}});
   return {outcome,steps};
  };
  const untouched=async()=>{
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
   expect(await exists(live,'apps/new')).toBe(false);
   expect(await read(live,'tests/integration/a.test.ts')).toBe('// test\n');
   expect(await read(live,'scripts/run.sh')).toBe('#!/bin/sh\necho run\n');
   expect((await stat(join(live,'scripts/run.sh'))).mode&0o777).toBe(0o755);
  };

  it('backs up, stops, writes, checks, builds, starts and waits for health, in that order',async()=>{
   const plan=await change(),runtime=new FakeRuntime();
   const {outcome,steps}=await run(runtime,plan.files);
   expect(outcome).toMatchObject({state:'succeeded',backup:'/backups/one'});
   expect(runtime.calls).toEqual(['backup','stop','verify','build','start','health']);
   expect(steps).toEqual(['recheck:running','recheck:ok','backup:running','backup:ok','stop:running','stop:ok','apply:running','apply:ok','verify:running','verify:ok','build:running','build:ok','start:running','start:ok','health:running','health:ok']);
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=2;\n');
   expect(await read(live,'apps/new/deep/c.ts')).toBe('export const c=1;\n');
   expect(await exists(live,'tests/integration/a.test.ts')).toBe(false);
   // A modified file keeps the mode it had in the live tree, even though the candidate's write tool dropped the executable bit.
   expect((await stat(join(live,'scripts/run.sh'))).mode&0o777).toBe(0o755);
   expect((await readJournal(dir)).phase).toBe('applied');
  });

  it.each([
   ['verify',1,['backup','stop','verify','stop','start','health']],
   ['build',1,['backup','stop','verify','build','stop','build','start','health']],
   ['start',1,['backup','stop','verify','build','start','stop','build','start','health']],
   ['health',1,['backup','stop','verify','build','start','health','stop','build','start','health']],
  ] as const)('puts every file back byte for byte when %s fails, and runs the old version again',async(failing,nth,expected)=>{
   const plan=await change(),runtime=new FakeRuntime().failure(failing,nth);
   const {outcome,steps}=await run(runtime,plan.files);
   expect(outcome.state).toBe('rolled_back');
   expect(outcome.message).toContain(failing+' failed');
   expect(runtime.calls).toEqual([...expected]);
   expect(steps).toContain('rollback:ok');
   await untouched();
   expect(await readdir(join(live,'apps'))).not.toContain('new');
   expect((await readJournal(dir)).phase).toBe('restored');
  });

  it('changes nothing when live moved since the proposal, the backup fails or AgentOS refuses to stop',async()=>{
   const plan=await change();
   await write(live,'apps/control/src/a.ts','export const a="someone else";\n');
   const moved=new FakeRuntime();
   expect((await run(moved,plan.files)).outcome).toMatchObject({state:'failed'});
   expect(moved.calls).toEqual([]);
   await write(live,'apps/control/src/a.ts','export const a=1;\n');
   const noBackup=new FakeRuntime().failure('backup');
   expect((await run(noBackup,plan.files)).outcome.state).toBe('failed');
   expect(noBackup.calls).toEqual(['backup']);
   const busy=new FakeRuntime().failure('stop');
   const {outcome}=await run(busy,plan.files);
   expect(outcome.state).toBe('failed');expect(outcome.message).toContain('아무것도 바꾸지 않았습니다');
   expect(busy.calls).toEqual(['backup','stop']);
   await untouched();
  });

  it('is uncertain, and keeps the saved files, when even the rollback cannot bring the old version back',async()=>{
   const plan=await change(),runtime=new FakeRuntime().failure('health',1).failure('start',2);
   const {outcome}=await run(runtime,plan.files);
   expect(outcome.state).toBe('uncertain');
   expect(outcome.message).toContain(join(dir,'rollback'));
   // The files themselves were restored before the restart failed, and the saved copies are still there for the owner.
   await untouched();
   expect(await read(join(dir,'rollback'),'apps/control/src/a.ts')).toBe('export const a=1;\n');
  });

  it('puts a half-written upgrade back from its journal, and can be run again',async()=>{
   const plan=await change();
   await writeUpgrade(live,dir,plan.files);
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=2;\n');
   await restoreUpgrade(live,dir);await untouched();
   await restoreUpgrade(live,dir);await untouched();
   // A failure before the first live write left no journal and nothing to put back.
   const empty=join(base,'empty');await mkdir(empty);
   await restoreUpgrade(live,empty);
  });

  it('reverts the latest upgrade, and refuses once the source has changed again',async()=>{
   const plan=await change(),runtime=new FakeRuntime();
   await run(runtime,plan.files);
   const steps:string[]=[],progress=async(name:string,state:string)=>{steps.push(name+':'+state);};
   await write(live,'apps/control/src/a.ts','export const a="later";\n');
   const refused=new FakeRuntime();
   expect(await revertUpgrade({live,dir,runtime:refused,progress})).toMatchObject({state:'failed'});
   expect(refused.calls).toEqual([]);
   await write(live,'apps/control/src/a.ts','export const a=2;\n');
   const reverting=new FakeRuntime();
   expect(await revertUpgrade({live,dir,runtime:reverting,progress})).toMatchObject({state:'reverted'});
   expect(reverting.calls).toEqual(['stop','build','start','health']);
   await untouched();
   expect(await revertUpgrade({live,dir,runtime:new FakeRuntime(),progress})).toMatchObject({state:'failed'});
  });

  it('makes the live tree the starting point of the next change after an upgrade',async()=>{
   const plan=await change();
   await run(new FakeRuntime(),plan.files);
   expect((await planUpgrade(live,candidate)).conflicts).toEqual([]);
   await rebaseCandidate(live,candidate);
   await write(candidate,'apps/control/src/a.ts','export const a=3;\n');
   const next=await planUpgrade(live,candidate);
   expect(next.conflicts).toEqual([]);
   expect(next.files.map(file=>file.path)).toEqual(['apps/control/src/a.ts']);
   expect([...(await scanTree(live)).keys()]).not.toContain('apps/web/dist/index.html');
  });
 });
});
