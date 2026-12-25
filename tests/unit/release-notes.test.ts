import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {afterAll,describe,expect,it} from 'vitest';

/* scripts/release-notes.py: a release says what changed since the last good one (owner, 2026-12-26). */
const root=resolve(import.meta.dirname,'../..'),dir=mkdtempSync(join(tmpdir(),'notes-')),file=join(dir,'CHANGELOG.md');
afterAll(()=>rmSync(dir,{recursive:true,force:true}));
const changelog='# Changelog\n\n## Unreleased\n\n- not yet\n\n## [0.1.3] - 2026-01-03\n\n- third [doc](docs/a.md)\n\n## [0.1.2] - 2026-01-02\n\n- withdrawn change\n\n## [0.1.1] - 2026-01-01\n\n- old\n';
const run=(version:string,since:string)=>{writeFileSync(file,changelog);return spawnSync('python3',['-B',join(root,'scripts/release-notes.py'),version,'--since',since,'--repo','o/r','--changelog',file],{encoding:'utf8'});};

describe('release notes',()=>{
 it('list everything since the last good release, a withdrawn one in between included',()=>{
  const {stdout,status}=run('0.1.3','v0.1.1');
  expect(status).toBe(0);
  expect(stdout).toContain('## 0.1.1 이후 바뀐 점');
  expect(stdout).toContain('- third [doc](https://github.com/o/r/blob/v0.1.3/docs/a.md)');expect(stdout).toContain('- withdrawn change');
  expect(stdout).not.toContain('- old');expect(stdout).not.toContain('- not yet');
  expect(stdout).toContain('compare/v0.1.1...v0.1.3');expect(stdout).toContain('install.sh');
 });
 it('leave out the withdrawn note for consecutive releases',()=>{
  const {stdout}=run('0.1.3','0.1.2');
  expect(stdout).toContain('- third');expect(stdout).not.toContain('withdrawn');expect(stdout).not.toContain('정식 릴리스로 남아');
 });
 it('fail for a version without changes or a wrong start',()=>{
  expect(run('0.1.4','0.1.3').status).not.toBe(0);expect(run('0.1.2','0.1.3').status).not.toBe(0);
 });
});
