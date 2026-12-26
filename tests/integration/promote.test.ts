import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';

/*
 * scripts/promote.sh (docs/release.md) with real git against a local bare "origin" (no network, nothing pushed anywhere else).
 * HOME points into the temporary directory so the defaults (~/code/agent-os) can never reach the real production checkout.
 * The working copy is a plain directory (not git), like agentos-next.
 */
const script=resolve(import.meta.dirname,'../../scripts/promote.sh');
const deploy=resolve(import.meta.dirname,'../../scripts/deploy-staging.sh');

let root='',origin='',source='',home='';
const env=()=>({...process.env,HOME:home,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_TERMINAL_PROMPT:'0'});
const git=(cwd:string,...args:string[])=>{
 const result=spawnSync('git',['-C',cwd,'-c','user.name=t','-c','user.email=t@t','-c','commit.gpgsign=false',...args],{encoding:'utf8',env:env()});
 if(result.status!==0)throw new Error('git '+args.join(' ')+': '+result.stderr);
 return result.stdout.trim();
};
const has=(ref:string)=>spawnSync('git',['-C',origin,'rev-parse','-q','--verify',ref],{env:env()}).status===0;
const write=(path:string,text:string)=>{mkdirSync(dirname(join(source,path)),{recursive:true});writeFileSync(join(source,path),text);};
const remove=(path:string)=>rmSync(join(source,path),{force:true});
const pkg=(version:string)=>write('package.json',JSON.stringify({name:'agent-os',version,private:true},null,2)+'\n');
const changelog=(...versions:string[])=>write('CHANGELOG.md','# Changelog\n\n## Unreleased\n- next\n\n'+versions.map(v=>'## ['+v+'] - 2026-12-15\n- release '+v+' notes\n').join('\n'));
const run=(...args:string[])=>{
 const result=spawnSync('bash',[script,...args],{encoding:'utf8',env:env()});
 const last=result.stdout.trim().split('\n').at(-1)??'';
 return {status:result.status,stderr:result.stderr,json:last.startsWith('{')?JSON.parse(last) as Record<string,unknown>:null};
};
const hashNow=()=>{
 const result=spawnSync('bash',[deploy,'--hash-only','--source',source,'--base','none'],{encoding:'utf8',env:env()});
 if(result.status!==0)throw new Error(result.stderr);
 return (JSON.parse(result.stdout.trim().split('\n').at(-1)!) as {sourceHash:string}).sourceHash;
};
/** What deploy-staging.sh prints after a deploy to dev-mac (its last stdout line), saved to a file. */
const stagingResult=(over:Record<string,unknown>={})=>{
 const file=join(root,'staging-'+Math.random().toString(36).slice(2)+'.json');
 const result={ok:true,remote:'dev-mac',dir:'code/agent-os-dev',at:'2026-12-15T01:02:03Z',sourceHash:hashNow(),previousHash:'',filledFromBase:[],durationSec:90,stages:{},install:'cloned',helpers:{rust:'cloned',vz:'cloned'},health:'ready',healthCode:200,tests:'passed',testSpec:'tests/integration/a.test.ts',failedStage:null,error:null,rolledBack:false,rollbackHealth:null,freeGb:120,...over};
 writeFileSync(file,'[deploy-staging] progress lines may be saved too\n'+JSON.stringify(result)+'\n');
 return file;
};
const push=(file:string,...extra:string[])=>run('push','--source',source,'--base','none','--remote',origin,'--staging-result',file,...extra);
const tag=(version:string,...extra:string[])=>run('tag',version,'--remote',origin,...extra);
/** A commit made on the remote by someone else (not through promote.sh). */
/** A commit on the branch that changes no file (like an empty "ci: …" commit that wakes up GitHub Actions). */
const emptyCommit=(branch:string)=>{
 const clone=join(root,'clone-'+Math.random().toString(36).slice(2));
 git(root,'clone','-q','-b',branch,origin,clone);
 git(clone,'commit','-q','--allow-empty','-m','ci: wake Actions');git(clone,'push','-q','origin',branch);
};
const foreignCommit=(branch:string,path:string,text:string)=>{
 const clone=join(root,'clone-'+Math.random().toString(36).slice(2));
 git(root,'clone','-q','-b',branch,origin,clone);
 writeFileSync(join(clone,path),text);git(clone,'add','-A');git(clone,'commit','-qm','foreign');git(clone,'push','-q','origin',branch);
};

beforeEach(()=>{
 root=realpathSync(mkdtempSync(join(tmpdir(),'promote-')));
 origin=join(root,'origin.git');source=join(root,'agentos-next');home=join(root,'home');
 mkdirSync(home);mkdirSync(source);
 git(root,'init','--bare','-q','-b','main',origin);
 pkg('1.2.0');changelog('1.2.0');write('pnpm-lock.yaml','lockfileVersion: 9\n');write('apps/control/a.ts','export const a=1;\n');write('tsconfig.json','{}\n');
 write('node_modules/x/index.js','never sent\n');write('.agentos-candidate.json','{}\n');
});
afterEach(()=>rmSync(root,{recursive:true,force:true}));

/** Each test runs several bash/git processes; under a loaded machine 5 s (the default) is too short. */
const slow={timeout:60_000};
describe('promote.sh push',slow,()=>{
 it('refuses a tree dev-mac did not verify, or a failed staging deploy, and pushes nothing',()=>{
  const wrong=push(stagingResult({sourceHash:'0'.repeat(64)}));
  expect(wrong.status).toBe(2);expect(wrong.stderr).toContain('dev-mac에서 검증한 트리가 아닙니다');
  const file=stagingResult();
  write('apps/control/a.ts','export const a=2;// edited after the deploy\n');
  const edited=push(file);
  expect(edited.status).toBe(2);expect(edited.stderr).toContain('dev-mac에서 검증한 트리가 아닙니다');
  const failed=push(stagingResult({ok:false,failedStage:'health'}));
  expect(failed.status).toBe(2);expect(failed.stderr).toMatch(/did not succeed/);
  expect(run('push','--source',source,'--remote',origin).status).toBe(1);// --staging-result is required
  expect(has('refs/heads/dev')).toBe(false);
 });
 it('dry-run checks only; push commits exactly the exported tree with the dev-mac record and is idempotent',()=>{
  const file=stagingResult();
  const dry=push(file,'--dry-run');
  expect(dry.status,dry.stderr).toBe(0);expect(dry.json).toMatchObject({ok:true,dryRun:true,command:'push'});
  expect(has('refs/heads/dev')).toBe(false);

  const done=push(file);
  expect(done.status,done.stderr).toBe(0);
  const hash=hashNow();
  expect(done.json).toMatchObject({ok:true,command:'push',branch:'dev',sourceHash:hash});
  expect(git(origin,'rev-parse','dev')).toBe(done.json!.commit);
  expect(git(origin,'ls-tree','-r','--name-only','dev').split('\n').sort()).toEqual(['CHANGELOG.md','apps/control/a.ts','package.json','pnpm-lock.yaml','tsconfig.json']);
  const message=git(origin,'log','-1','--format=%B','dev');
  expect(message).toContain('Neo-Verified-Source: '+hash);
  expect(message).toContain('Neo-Verified-At: 2026-12-15T01:02:03Z');
  expect(message).toContain('Neo-Tests: passed (tests/integration/a.test.ts)');
  expect(git(origin,'log','-1','--format=%an|%cn','dev')).toBe('jung-geun|AgentOS Agent');

  const count=git(origin,'rev-list','--count','dev');
  expect(push(file).status).toBe(0);// same tree, same record: nothing new
  expect(git(origin,'rev-list','--count','dev')).toBe(count);
 });
 it('refuses to delete root files from dev that the working copy merely lacks, unless --allow-deletions',()=>{
  write('vitest.hosted.config.ts','export default {};\n');
  expect(push(stagingResult()).status).toBe(0);
  remove('vitest.hosted.config.ts');remove('apps/control/a.ts');write('apps/control/b.ts','export const b=1;\n');
  const file=stagingResult();
  const refused=push(file);
  expect(refused.status).toBe(2);expect(refused.stderr).toContain('vitest.hosted.config.ts');expect(refused.stderr).toContain('--allow-deletions');
  const allowed=push(file,'--allow-deletions');
  expect(allowed.status,allowed.stderr).toBe(0);
  const files=git(origin,'ls-tree','-r','--name-only','dev').split('\n');
  expect(files).not.toContain('vitest.hosted.config.ts');expect(files).not.toContain('apps/control/a.ts');expect(files).toContain('apps/control/b.ts');
 });
});

describe('promote.sh tag',slow,()=>{
 it('fast-forwards main to the verified dev commit and pushes an annotated tag with the CHANGELOG section and the dev-mac record',()=>{
  expect(push(stagingResult()).status).toBe(0);
  const dev=git(origin,'rev-parse','dev'),hash=hashNow();
  const dry=tag('v1.2.0','--dry-run');
  expect(dry.status,dry.stderr).toBe(0);expect(dry.json).toMatchObject({dryRun:true,tag:'v1.2.0',commit:dev});
  expect(has('refs/tags/v1.2.0')).toBe(false);expect(has('refs/heads/main')).toBe(false);

  const done=tag('v1.2.0');
  expect(done.status,done.stderr).toBe(0);expect(done.json).toMatchObject({ok:true,command:'tag',tag:'v1.2.0',commit:dev});
  expect(git(origin,'rev-parse','main')).toBe(dev);
  expect(git(origin,'cat-file','-t','v1.2.0')).toBe('tag');
  expect(git(origin,'rev-parse','v1.2.0^{commit}')).toBe(dev);
  const annotation=git(origin,'for-each-ref','--format=%(contents)','refs/tags/v1.2.0');
  expect(annotation).toMatch(/^AgentOS v1\.2\.0\n\n- release 1\.2\.0 notes/);
  expect(annotation).toContain('Neo-Verified-Source: '+hash);expect(annotation).toContain('Dev-Commit: '+dev);
  expect(annotation).not.toContain('Unreleased');

  expect(tag('v1.2.0').stderr).toMatch(/already exists/);
  // the next release: version and CHANGELOG raised in the working copy, deployed, promoted
  pkg('1.1.9');changelog('1.1.9','1.2.0');expect(push(stagingResult()).status).toBe(0);
  const older=tag('v1.1.9');expect(older.status).toBe(2);expect(older.stderr).toMatch(/not newer/);
 });
 it('refuses without a CHANGELOG section or with a different package.json version, and never edits package.json',()=>{
  pkg('1.3.0');expect(push(stagingResult()).status).toBe(0);
  const noSection=tag('v1.3.0');
  expect(noSection.status).toBe(2);expect(noSection.stderr).toMatch(/CHANGELOG\.md has no section for v1\.3\.0/);
  changelog('1.3.0','1.2.0');expect(push(stagingResult()).status).toBe(0);
  const mismatch=tag('v1.4.0');
  expect(mismatch.status).toBe(2);expect(mismatch.stderr).toMatch(/package\.json version is 1\.3\.0/);
  expect(git(origin,'show','dev:package.json')).toContain('"version": "1.3.0"');
  expect(tag('v1.3.0').status).toBe(0);
  expect(tag('1.3.1').status).toBe(1);expect(tag('v1.3.1-rc.1').status).toBe(1);
  expect(has('refs/tags/v1.4.0')).toBe(false);
 });
 it('an empty commit on top of a verified one is tagged with that record; one that changes a file is not',()=>{
  expect(push(stagingResult()).status).toBe(0);
  foreignCommit('dev','apps/note.txt','changed after dev-mac\n');emptyCommit('dev');
  const changed=tag('v1.2.0');
  expect(changed.status).toBe(2);expect(changed.stderr).toMatch(/no dev-mac verification record/);
  // Verified again (the push drops the foreign file), then two empty commits on top: tagged with that record.
  expect(push(stagingResult()).status).toBe(0);
  emptyCommit('dev');emptyCommit('dev');
  const tagged=tag('v1.2.0');
  expect(tagged.status).toBe(0);expect(tagged.stderr).toMatch(/검증 기록: [0-9a-f]{12} \(파일 내용이/);
  expect(git(origin,'cat-file','-p','refs/tags/v1.2.0')).toMatch(/^Neo-Verified-Source: [0-9a-f]{64}$/m);
 });
 it('a main that took the commit through a pull request stays as it is and only the tag is pushed; other files in the merge refuse it',()=>{
  expect(push(stagingResult()).status).toBe(0);
  const merge=(change?:string)=>{
   const clone=join(root,'clone-'+Math.random().toString(36).slice(2));
   git(root,'clone','-q','-b','main',origin,clone);git(clone,'merge','-q','--no-ff','--no-commit','origin/dev');
   if(change)writeFileSync(join(clone,change),'x\n');
   git(clone,'add','-A');git(clone,'commit','-qm','Merge pull request');git(clone,'push','-q','origin','main');
  };
  const first=git(origin,'rev-parse','dev');git(origin,'update-ref','refs/heads/main',first);
  for(const version of ['1.3.0','1.4.0']){
   pkg(version);changelog(version,'1.2.0');expect(push(stagingResult()).status).toBe(0);
   merge();
   const dev=git(origin,'rev-parse','dev'),main=git(origin,'rev-parse','main');expect(main).not.toBe(dev);
   const done=tag('v'+version,'--commit',dev);
   expect(done.status,done.stderr).toBe(0);expect(done.stderr).toContain('already contains');
   expect(git(origin,'rev-parse','v'+version+'^{commit}')).toBe(dev);expect(git(origin,'rev-parse','main')).toBe(main);
  }
  pkg('1.5.0');changelog('1.5.0','1.2.0');expect(push(stagingResult()).status).toBe(0);
  merge('hotfix.txt');
  const other=tag('v1.5.0');expect(other.status).toBe(2);expect(other.stderr).toMatch(/no fast-forward/);
  expect(has('refs/tags/v1.5.0')).toBe(false);
 });
 it('refuses a dev commit without the dev-mac record and a main that cannot fast-forward',()=>{
  expect(push(stagingResult()).status).toBe(0);
  foreignCommit('dev','note.txt','pushed around promote.sh\n');
  const unverified=tag('v1.2.0');
  expect(unverified.status).toBe(2);expect(unverified.stderr).toMatch(/no dev-mac verification record/);
  expect(tag('v1.2.0','--dry-run','--allow-unverified').status).toBe(0);
  // main moved on its own: tagging the verified dev commit would need a merge dev-mac never ran
  const verified=git(origin,'rev-parse','dev~1');
  git(origin,'update-ref','refs/heads/main',verified);
  foreignCommit('main','hotfix.txt','x\n');
  const diverged=tag('v1.2.0','--commit',verified);
  expect(diverged.status).toBe(2);expect(diverged.stderr).toMatch(/no fast-forward/);
  expect(has('refs/tags/v1.2.0')).toBe(false);
 });
});
