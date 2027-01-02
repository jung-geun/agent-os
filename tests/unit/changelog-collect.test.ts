import {spawnSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterEach,beforeEach,expect,it} from 'vitest';

const script=resolve(import.meta.dirname,'../../scripts/changelog-collect.py');
const old='## [0.1.1] - 2026-01-02\n\n- second\n\n## [0.1.0] - 2026-01-01\n\n- first\n\n- history without a version\n';
let root:string;
beforeEach(async()=>{root=await mkdtemp(join(tmpdir(),'tarsus-changelog-'));await mkdir(join(root,'changes'));await writeFile(join(root,'changes','README.md'),'# about\n');});
afterEach(()=>rm(root,{recursive:true,force:true}));
const run=(...args:string[])=>spawnSync('python3',[script,...args,'--root',root,'--date','2026-01-03'],{encoding:'utf8'});
const log=()=>readFile(join(root,'CHANGELOG.md'),'utf8');

it('gathers the notes in issue order after the unreleased ones, and keeps the history byte for byte',async()=>{
 await writeFile(join(root,'CHANGELOG.md'),'# Changelog\n\n## Unreleased\n\n- by hand\n\n'+old);
 await writeFile(join(root,'changes','112-b.md'),'- twelve\n');await writeFile(join(root,'changes','9-a.md'),'- nine\n  more\n');
 expect(run('0.1.2').status).toBe(0);
 expect(await log()).toBe('# Changelog\n\n## [0.1.2] - 2026-01-03\n\n- by hand\n- nine\n  more\n- twelve\n\n'+old);
 expect(existsSync(join(root,'changes','112-b.md'))).toBe(false);expect(existsSync(join(root,'changes','README.md'))).toBe(true);
 // The same version twice, and a version without changes, change nothing.
 const before=await log();
 expect(run('0.1.2').status).toBe(1);expect(run('0.1.3').status).toBe(1);expect(await log()).toBe(before);
});
it('refuses a badly named or formatted note and leaves every file alone',async()=>{
 await writeFile(join(root,'CHANGELOG.md'),'# Changelog\n\n'+old);
 for(const [name,body] of [['note.md','- x'],['1-a.md','text'],['1-a.md','- x\n## heading']] as const){
  await writeFile(join(root,'changes',name),body);
  expect(run('--check').status,name+body).toBe(1);expect(run('0.1.2').status).toBe(1);
  expect(await log()).toBe('# Changelog\n\n'+old);expect(existsSync(join(root,'changes',name))).toBe(true);
  await rm(join(root,'changes',name));
 }
 expect(run('--check').status).toBe(0);
});
