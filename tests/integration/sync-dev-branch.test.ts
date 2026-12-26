import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {spawnSync} from 'node:child_process';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';

/* Real git in temporary directories (a bare "origin" on disk, no network). The fake secrets are assembled at run time so this file
   itself never looks like a credential to the scan. */
const script=resolve(import.meta.dirname,'../../scripts/sync-dev-branch.sh');
const key='-----BEGIN '+'OPENSSH PRIVATE KEY-----';
const ghToken='ghp'+'_'+'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';

let root='',origin='',source='',worktree='',allow='';
const git=(cwd:string,...args:string[])=>{
 const result=spawnSync('git',['-C',cwd,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_AUTHOR_NAME:'t',GIT_AUTHOR_EMAIL:'t@t',GIT_COMMITTER_NAME:'t',GIT_COMMITTER_EMAIL:'t@t'}});
 if(result.status!==0)throw new Error('git '+args.join(' ')+': '+result.stderr);
 return result.stdout.trim();
};
const write=(path:string,text:string)=>{mkdirSync(dirname(join(source,path)),{recursive:true});writeFileSync(join(source,path),text);};
const sync=(extra:Record<string,string>={})=>spawnSync('bash',[script,source,worktree],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',AGENTOS_SYNC_REMOTE:origin,AGENTOS_SYNC_ALLOW:allow,AGENTOS_PUBLISH_DENY:join(root,'no-such-deny.txt'),...extra}});
const snapshot=()=>({head:git(source,'rev-parse','HEAD'),branch:git(source,'rev-parse','--abbrev-ref','HEAD'),cached:git(source,'diff','--cached'),status:git(source,'status','--porcelain=v1','-uall','--ignored')});
const originFile=(path:string)=>git(origin,'show','dev:'+path);
const originHas=(path:string)=>spawnSync('git',['-C',origin,'cat-file','-e','dev:'+path]).status===0;

beforeEach(()=>{
 root=realpathSync(mkdtempSync(join(tmpdir(),'sync-dev-')));
 origin=join(root,'origin.git');source=join(root,'source');worktree=join(root,'source-dev-sync');allow=join(root,'allow');
 writeFileSync(allow,'# allowed\nfixtures/fake.txt\n');
 git(root,'init','--bare','-q','-b','dev',origin);
 mkdirSync(source);git(source,'init','-q','-b','main');
 write('.gitignore','ignored.log\nnode_modules/\n');write('a.txt','a1\n');write('dir/b.txt','b1\n');write('gone.txt','bye\n');
 git(source,'add','-A');git(source,'commit','-qm','one');
 write('a.txt','a1 edited, uncommitted\n');write('untracked.txt','u\n');write('ignored.log','ignored\n');write('node_modules/x/index.js','x\n');
 write('staged.txt','staged\n');git(source,'add','staged.txt');
});
afterEach(()=>rmSync(root,{recursive:true,force:true}));

describe('sync-dev-branch.sh',()=>{
 it('creates the worktree, pushes dev, mirrors files and leaves the source untouched',()=>{
  const before=snapshot();
  const first=sync();
  expect(first.status,first.stderr).toBe(0);
  expect(first.stdout).toMatch(/pushed [0-9a-f]+/);
  expect(existsSync(join(worktree,'.git'))).toBe(true);
  expect(snapshot()).toEqual(before);
  expect(originFile('a.txt')).toBe('a1 edited, uncommitted');
  expect(originFile('untracked.txt')).toBe('u');
  expect(originFile('staged.txt')).toBe('staged');
  expect(originHas('ignored.log')).toBe(false);
  expect(originHas('node_modules/x/index.js')).toBe(false);
  expect(git(origin,'log','-1','--format=%an <%ae>%n%s','dev')).toBe('jung-geun <58395394+jung-geun@users.noreply.github.com>\nAgentOS: sync running install');
  expect(git(origin,'log','-1','--format=%cn|%(trailers:key=Co-authored-by,valueonly)','dev')).toBe('AgentOS Agent|AgentOS Agent <agentos@localhost>');
  expect(existsSync(join(worktree,'ignored.log'))).toBe(false);

  const count=git(origin,'rev-list','--count','dev');
  const second=sync();
  expect(second.status,second.stderr).toBe(0);
  expect(second.stdout).toMatch(/nothing changed/);
  expect(git(origin,'rev-list','--count','dev')).toBe(count);
  expect(snapshot()).toEqual(before);
 });

 it('mirrors modified, deleted and new files with a custom message',()=>{
  expect(sync().status).toBe(0);
  write('a.txt','a2\n');rmSync(join(source,'gone.txt'));write('dir/new.txt','n\n');
  const before=snapshot();
  const run=sync({AGENTOS_SYNC_MESSAGE:'custom message'});
  expect(run.status,run.stderr).toBe(0);
  expect(originFile('a.txt')).toBe('a2');
  expect(originHas('gone.txt')).toBe(false);
  expect(originFile('dir/new.txt')).toBe('n');
  expect(git(origin,'log','-1','--format=%s','dev')).toBe('custom message');
  expect(snapshot()).toEqual(before);
  expect(readFileSync(join(source,'a.txt'),'utf8')).toBe('a2\n');
 });

 it('refuses a secret: exit 2, nothing pushed, the value is never printed',()=>{
  expect(sync().status).toBe(0);
  const head=git(origin,'rev-parse','dev');
  write('config/leak.txt','token='+ghToken+'\n');write('other/key.txt',key+'\nabc\n');write('.env.local','A=1\n');
  const before=snapshot();
  const run=sync();
  expect(run.status).toBe(2);
  const output=run.stdout+run.stderr;
  expect(output).toContain('config/leak.txt');expect(output).toContain('other/key.txt');expect(output).toContain('.env.local');
  expect(output).not.toContain(ghToken);expect(output).not.toContain('OPENSSH');
  expect(git(origin,'rev-parse','dev')).toBe(head);
  expect(git(worktree,'diff','--cached','--name-only')).toBe('');
  expect(snapshot()).toEqual(before);
 });

 it('pushes a secret-looking value in an allow-listed path',()=>{
  write('fixtures/fake.txt','token='+ghToken+'\n');
  const run=sync();
  expect(run.status,run.stderr).toBe(0);
  expect(originHas('fixtures/fake.txt')).toBe(true);
 });

 it('passes obviously fake test fixtures under tests/ but still refuses real-looking values there and fake-marked values elsewhere',()=>{
  const fakeSlack='xox'+'b-1111111111-2222222222-fakeBotTokenForTestsOnly';
  const fakeKey='sk'+'-ant-api03-fixture-not-a-real-key-0123456789';
  write('tests/integration/fake-x.ts','export const t="'+fakeSlack+'";\n');write('tests/integration/y.test.ts','const k="'+fakeKey+'";\n');
  expect(sync().status).toBe(0);
  expect(originHas('tests/integration/fake-x.ts')).toBe(true);
  write('tests/integration/real.test.ts','const t="'+ghToken+'";\n');write('src/conf.ts','const t="'+fakeSlack+'";\n');
  const run=sync();
  expect(run.status).toBe(2);
  expect(run.stderr).toContain('tests/integration/real.test.ts');expect(run.stderr).toContain('src/conf.ts');
  expect(run.stderr).not.toContain('fake-x.ts');expect(run.stderr+run.stdout).not.toContain(ghToken);
 });

 it('passes a one-line stand-in private key under tests/ and allow-listed config .env files; a full multi-line key or another .env is still refused',()=>{
  const d='-----',stub=d+'BEGIN OPENSSH PRIVATE KEY'+d+'\\nb3BlbnNzaC1rZXktdjEAAAAA\\nLINE2==\\n'+d+'END OPENSSH PRIVATE KEY'+d;
  write('tests/integration/vm.test.ts','const key=\''+stub+'\';\n');
  mkdirSync(join(source,'infra','os','session'),{recursive:true});write('infra/os/session/session.env','AGENTOS_MODE=local\n');
  writeFileSync(join(source,'scripts-allow'),'infra/os/session/session.env\n');
  expect(sync({AGENTOS_SYNC_ALLOW:join(source,'scripts-allow')}).status).toBe(0);
  expect(originHas('tests/integration/vm.test.ts')).toBe(true);expect(originHas('infra/os/session/session.env')).toBe(true);
  write('tests/integration/real-key.test.ts','const key=`'+d+'BEGIN OPENSSH PRIVATE KEY'+d+'\n'+'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQ\n`;\n');
  write('config/other.env','X=1\n');
  const run=sync({AGENTOS_SYNC_ALLOW:join(source,'scripts-allow')});
  expect(run.status).toBe(2);
  expect(run.stderr).toContain('tests/integration/real-key.test.ts');expect(run.stderr).toContain('config/other.env');
  expect(run.stderr).not.toContain('vm.test.ts');expect(run.stderr).not.toContain('session.env');
 });

 it('refuses a tree that matches the private-pattern file (whole tree, case-insensitive), listing file names only; a missing file only warns',()=>{
  const deny=join(root,'deny.txt');
  writeFileSync(deny,'# private identifiers\n\nsecret-host-[0-9]+\n');
  write('dir/old.txt','connect to SECRET-HOST-42 now\n');
  const first=sync({AGENTOS_PUBLISH_DENY:deny});
  expect(first.status,first.stderr).toBe(2);
  expect(first.stderr).toContain('dir/old.txt');
  expect(first.stderr).not.toMatch(/secret-host/i);
  expect(first.stdout).not.toMatch(/secret-host/i);
  expect(spawnSync('git',['-C',origin,'rev-parse','--verify','--quiet','dev']).status).not.toBe(0);
  // the offending file is unchanged on a later run (it was committed earlier in a real flow): the whole tree is checked, not the diff
  write('dir/old.txt','clean\n');
  const clean=sync({AGENTOS_PUBLISH_DENY:deny});
  expect(clean.status,clean.stderr).toBe(0);
  write('other.txt','harmless\n');
  write('dir/old.txt','secret-host-7 again\n');
  const again=sync({AGENTOS_PUBLISH_DENY:deny});
  expect(again.status).toBe(2);
  write('dir/old.txt','clean\n');
  const missing=sync();
  expect(missing.status,missing.stderr).toBe(0);
  expect(missing.stderr).toMatch(/warning: no .*no-such-deny\.txt/);
 });

 it('refuses a pattern file with an invalid regular expression without printing it',()=>{
  const deny=join(root,'bad-deny.txt');
  writeFileSync(deny,'broken(pattern\n');
  const result=sync({AGENTOS_PUBLISH_DENY:deny});
  expect(result.status).toBe(2);
  expect(result.stderr).not.toContain('broken(pattern');
 });

 it('stops with exit 3 when dev diverged in a way that cannot be rebased',()=>{
  expect(sync().status).toBe(0);
  // Someone else pushes a change to a.txt on origin/dev; our local sync commit changes it too and was never pushed.
  const other=join(root,'other');git(root,'clone','-q','-b','dev',origin,other);
  writeFileSync(join(other,'a.txt'),'theirs\n');git(other,'commit','-qam','theirs');git(other,'push','-q','origin','dev');
  write('a.txt','ours 2\n');
  git(worktree,'reset','-q','--hard','HEAD');writeFileSync(join(worktree,'a.txt'),'ours local\n');git(worktree,'commit','-qam','local unpushed');
  const head=git(origin,'rev-parse','dev');
  const run=sync();
  expect(run.status).toBe(3);
  expect(git(origin,'rev-parse','dev')).toBe(head);
 });

 it('commits infra/github/workflows/*.yml as .github/workflows/ (the real Docker workflow passes the secret scan), follows edits and removals',()=>{
  const real=readFileSync(resolve(import.meta.dirname,'../../infra/github/workflows/docker-publish.yml'),'utf8');
  write('infra/github/workflows/docker-publish.yml',real);write('infra/github/workflows/lint.yaml','name: lint\n');write('infra/github/workflows/notes.txt','not a workflow\n');
  const before=snapshot();
  const first=sync();
  expect(first.status,first.stderr).toBe(0);
  expect(originFile('.github/workflows/docker-publish.yml')).toBe(real.trimEnd());
  expect(originFile('infra/github/workflows/docker-publish.yml')).toBe(real.trimEnd());
  expect(originFile('.github/workflows/lint.yaml')).toBe('name: lint');
  expect(originHas('.github/workflows/notes.txt')).toBe(false);
  // The source itself never gets a .github folder.
  expect(existsSync(join(source,'.github'))).toBe(false);
  expect(snapshot()).toEqual(before);
  // Unchanged: nothing to commit (the copies made again are identical).
  const again=sync();
  expect(again.status,again.stderr).toBe(0);
  expect(again.stdout).toMatch(/nothing changed/);
  // An edit of the source reaches the copy; a removed source removes the copy.
  write('infra/github/workflows/lint.yaml','name: lint v2\n');rmSync(join(source,'infra/github/workflows/docker-publish.yml'));
  const edited=sync();
  expect(edited.status,edited.stderr).toBe(0);
  expect(originFile('.github/workflows/lint.yaml')).toBe('name: lint v2');
  expect(originHas('.github/workflows/docker-publish.yml')).toBe(false);
  expect(originHas('infra/github/workflows/docker-publish.yml')).toBe(false);
  // A secret in a workflow source is still refused (it would be in both places).
  write('infra/github/workflows/lint.yaml','env:\n  TOKEN: '+ghToken+'\n');
  const leak=sync();
  expect(leak.status).toBe(2);
  expect(leak.stderr).toContain('.github/workflows/lint.yaml');expect(leak.stderr).toContain('infra/github/workflows/lint.yaml');
  expect(leak.stderr+leak.stdout).not.toContain(ghToken);
 });

 it('fast-forwards to commits others pushed to origin/dev',()=>{
  expect(sync().status).toBe(0);
  const other=join(root,'other');git(root,'clone','-q','-b','dev',origin,other);
  writeFileSync(join(other,'extra.txt'),'x\n');git(other,'add','-A');git(other,'commit','-qm','extra');git(other,'push','-q','origin','dev');
  write('a.txt','a3\n');
  const run=sync();
  expect(run.status,run.stderr).toBe(0);
  expect(originFile('a.txt')).toBe('a3');
  // The source repo has no extra.txt, so the mirror removes it again (dev follows the running install).
  expect(originHas('extra.txt')).toBe(false);
  expect(git(origin,'log','--format=%s','dev').split('\n')).toContain('extra');
 });
});
