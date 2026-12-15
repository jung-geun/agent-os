import Fastify from 'fastify';
import {execFile} from 'node:child_process';
import {mkdir,mkdtemp,readFile,rm,unlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {UpgradeStatus,type UpgradeProposal} from '@agent-os/contracts/upgrade';
import {UpgradeService,readProposal,registerUpgradeRoutes,upgradeDirectory} from '../../apps/control/src/upgrade.ts';
import type {UpgradeRuntime} from '../../apps/control/src/upgrade-core.ts';
import {ReleaseWatcher,changelogSection,newestRelease,parseVersion,selectStableTags,systemGit,systemTar,validRemote,versionOnlyChange,type GitRunner} from '../../apps/control/src/upgrade-releases.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {runUpgrade} from '../../scripts/upgrade.ts';

const run=promisify(execFile);
const sha='0123456789abcdef0123456789abcdef01234567';

describe('stable release tag selection',()=>{
 it('keeps only vMAJOR.MINOR.PATCH tags, newest first, and ignores pre-releases, peeled refs and junk',()=>{
  const out=[`${sha}\trefs/tags/v1.2.3`,`${sha}\trefs/tags/v1.10.0`,`${sha}\trefs/tags/v1.2.3-rc1`,`${sha}\trefs/tags/v2.0.0^{}`,`${sha}\trefs/tags/v1.2`,`${sha}\trefs/tags/1.4.0`,
   `${sha}\trefs/tags/vjunk`,`${sha}\trefs/tags/v01.2.3`,`${sha}\trefs/tags/v1.2.3+build`,`${sha}\trefs/heads/v9.9.9`,'garbage line',`${sha}\trefs/tags/v0.9.10`,`${sha}\trefs/tags/v1.2.3`].join('\n');
  expect(selectStableTags(out)).toEqual(['v1.10.0','v1.2.3','v0.9.10']);
  expect(selectStableTags('')).toEqual([]);
 });
 it('picks the newest tag only when it is newer than the installed version',()=>{
  expect(parseVersion('0.1.0')).toEqual([0,1,0]);expect(parseVersion('v0.1.0')).toEqual([0,1,0]);
  for(const bad of ['0.1','v1.2.3-rc1','latest','',null,undefined])expect(parseVersion(bad)).toBeNull();
  expect(newestRelease(['v0.2.0','v0.1.1'],[0,1,0])).toBe('v0.2.0');
  expect(newestRelease(['v0.1.10','v0.1.9'],[0,1,9])).toBe('v0.1.10');
  expect(newestRelease(['v0.1.0'],[0,1,0])).toBeNull();
  expect(newestRelease(['v0.0.9'],[0,1,0])).toBeNull();
  expect(newestRelease([],[0,1,0])).toBeNull();
 });
 it('reads the CHANGELOG section of a version, accepts version-only package.json bumps and validates remotes',()=>{
  const log='# Changelog\n\n## [0.3.0] - 2026-12-01\n- three\n\n## v0.2.0 — 2026-11-01\n\n### Added\n- **two** things\n\n## 0.1.0\n- one\n';
  expect(changelogSection(log,'v0.2.0')).toBe('### Added\n- **two** things');
  expect(changelogSection(log,'v0.3.0')).toBe('- three');
  expect(changelogSection(log,'v0.4.0')).toBeNull();
  expect(versionOnlyChange('{"name":"a","version":"0.1.0","dependencies":{"x":"1"}}','{"dependencies":{"x":"1"},"name":"a","version":"0.2.0"}')).toBe(true);
  expect(versionOnlyChange('{"name":"a","version":"0.1.0","dependencies":{"x":"1"}}','{"name":"a","version":"0.2.0","dependencies":{"x":"2"}}')).toBe(false);
  expect(versionOnlyChange('{"name":"a"}','not json')).toBe(false);
  for(const ok of ['git@github.com:jung-geun/agent-os.git','https://github.com/jung-geun/agent-os.git','ssh://git@github.com/a/b.git','/tmp/remote.git'])expect(validRemote(ok),ok).toBe(true);
  for(const bad of ['-oProxyCommand=touch /tmp/x','--upload-pack=x','a;b','git@host:a b','https://x/$(id)','\nfoo'])expect(validRemote(bad),bad).toBe(false);
 });
});

class Runtime implements UpgradeRuntime {
 calls:string[]=[];
 async backup(){this.calls.push('backup');return '/backups/test';}
 async stop(){this.calls.push('stop');}
 async verify(){this.calls.push('verify');}
 async build(){this.calls.push('build');}
 async start(){this.calls.push('start');}
 async health(){this.calls.push('health');}
}

// A local bare repository stands in for GitHub: real git, real tags, no network.
describe('release watcher against a local git remote',()=>{
 let base:string,live:string,remote:string,dev:string,privateDir:string,workspace:string,service:UpgradeService,spawned:{args:string[];dir:string}[],time:number,gitCalls:string[][];
 const home=()=>join(base,'home');
 const git=(cwd:string,...args:string[])=>run('git',['-c','user.name=AgentOS Test','-c','user.email=test@example.invalid','-c','init.defaultBranch=main','-c','commit.gpgsign=false','-c','tag.gpgsign=false',...args],{cwd,env:{...process.env,GIT_TERMINAL_PROMPT:'0'}});
 const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
 const read=(root:string,path:string)=>readFile(join(root,path),'utf8');
 const pkg=(version:string,extra='')=>`{\n  "name": "agent-os",\n  "version": "${version}",\n  "private": true${extra}\n}\n`;
 /** Commits everything in the developer clone, tags it and pushes the tag. */
 const release=async(tag:string,edit:()=>Promise<void>,message='release '+tag)=>{await edit();await git(dev,'add','-A');await git(dev,'commit','-q','-m',message);await git(dev,'tag','-a',tag,'-m',tag+' notes');await git(dev,'push','-q','origin','main',tag);};
 const watcher=(options:Partial<ConstructorParameters<typeof ReleaseWatcher>[0]>={})=>{
  const real=systemGit(process.env.HOME??home());
  const recording:GitRunner=(args,opts)=>{gitCalls.push([...args]);return real(args,opts);};
  return new ReleaseWatcher({upgrade:service,liveRoot:live,home:home(),privateDir,git:recording,extract:systemTar(process.env.HOME??home()),now:()=>time,...options});
 };
 const releases=async()=>(await service.list()).filter(item=>item.proposer==='release');

 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-releases-'));live=join(base,'live');remote=join(base,'remote.git');dev=join(base,'dev');privateDir=join(base,'private');workspace=join(base,'workspace');
  spawned=[];gitCalls=[];time=Date.parse('2026-12-08T00:00:00Z');
  await Promise.all([mkdir(privateDir,{recursive:true}),mkdir(workspace,{recursive:true}),mkdir(home(),{recursive:true})]);
  await write(live,'apps/control/src/a.ts','export const a=1;\n');
  await write(live,'apps/control/src/old.ts','export const old=true;\n');
  await write(live,'apps/web/src/b.ts','export const b=1;\n');
  await write(live,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');
  await write(live,'package.json',pkg('0.1.0'));
  await write(live,'tsconfig.json','{}\n');
  await write(live,'README.md','# AgentOS\n');
  await write(live,'CHANGELOG.md','# Changelog\n\n## 0.1.0\n- first\n');
  await git(base,'init','-q','--bare',remote);
  await git(live,'init','-q');await git(live,'add','-A');await git(live,'commit','-q','-m','initial');await git(live,'remote','add','origin',remote);await git(live,'push','-q','origin','HEAD:main');
  // A local file nobody committed: a release must never delete it.
  await write(live,'apps/control/src/local-note.ts','export const mine=1;\n');
  await git(base,'clone','-q','--branch','main',remote,dev);
  service=new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,now:()=>time,spawnRunner:(args,dir)=>{spawned.push({args,dir});}});
 },60000);
 afterEach(()=>rm(base,{recursive:true,force:true}));

 it('reports a remote without stable tags and reads the remote from the install\'s origin',async()=>{
  await git(dev,'tag','v0.5.0-rc1');await git(dev,'push','-q','origin','v0.5.0-rc1');
  const status=await watcher().check();
  expect(status).toMatchObject({auto:true,latestTag:null,remote,installedVersion:'v0.1.0',lastResult:{state:'no_tags'}});
  expect(gitCalls[0]).toEqual(['-C',live,'remote','get-url','origin']);
  expect(gitCalls[1]).toEqual(['ls-remote','--tags','--refs',remote]);
  expect(spawned).toEqual([]);
 },60000);

 it('applies a newer stable tag automatically through the upgrade runner, then reports up to date',async()=>{
  await release('v0.2.0',async()=>{
   await write(dev,'apps/control/src/a.ts','export const a=2;\n');
   await unlink(join(dev,'apps/control/src/old.ts'));
   await write(dev,'apps/control/src/new.ts','export const fresh=1;\n');
   await write(dev,'package.json',pkg('0.2.0'));
   await write(dev,'CHANGELOG.md','# Changelog\n\n## [0.2.0] - 2026-12-07\n### Changed\n- a is **2** now\n\n## 0.1.0\n- first\n');
   // Documentation does not make a release manual (docs/release.md): it is simply not applied.
   await write(dev,'docs/release-notes.md','# notes\n');
  });
  // A pre-release with a higher number is never picked.
  await git(dev,'tag','v0.9.0-rc1');await git(dev,'push','-q','origin','v0.9.0-rc1');
  const w=watcher(),status=await w.check();
  expect(status).toMatchObject({latestTag:'v0.2.0',lastResult:{state:'applying',tag:'v0.2.0'}});
  const [record]=await releases();
  expect(record).toMatchObject({proposer:'release',version:'v0.2.0',state:'approved',migrations:[]});
  expect(record!.summary).toBe('AgentOS v0.2.0 릴리스\n\n### Changed\n- a is **2** now');
  expect(record!.files.map(file=>[file.path,file.op])).toEqual([['apps/control/src/a.ts','modify'],['apps/control/src/new.ts','create'],['apps/control/src/old.ts','delete'],['package.json','modify'],['CHANGELOG.md','modify']].sort((a,b)=>a[0]!<b[0]!?-1:1));
  expect(spawned).toEqual([{args:['run',record!.id],dir:upgradeDirectory(privateDir,record!.id)}]);
  // Nothing in the live tree changed yet: only the runner applies.
  expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  expect(await read(join(upgradeDirectory(privateDir,record!.id),'stage'),'apps/control/src/a.ts')).toBe('export const a=2;\n');
  // The same tag is not proposed twice while it runs.
  expect((await w.check()).lastResult).toMatchObject({state:'applying'});expect(spawned).toHaveLength(1);

  // The same runner as for an approved proposal: backup, stop, apply, verify, build, start, health.
  const runtime=new Runtime();
  const outcome=await runUpgrade({privateDir,home:home()} as AppConfig,record!.id,'run',runtime,live);
  expect(outcome.state).toBe('succeeded');
  expect(runtime.calls).toEqual(['backup','stop','verify','build','start','health']);
  expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=2;\n');
  expect(await read(live,'apps/control/src/new.ts')).toBe('export const fresh=1;\n');
  await expect(read(live,'apps/control/src/old.ts')).rejects.toThrow();
  expect(await read(live,'apps/control/src/local-note.ts')).toBe('export const mine=1;\n');
  expect(JSON.parse(await read(live,'package.json')).version).toBe('0.2.0');
  expect((await readProposal(upgradeDirectory(privateDir,record!.id))).state).toBe('succeeded');

  expect(await w.check()).toMatchObject({installedVersion:'v0.2.0',lastResult:{state:'up_to_date'}});
  expect(spawned).toHaveLength(1);
 },90000);

 it('records a release that changes dependencies as needing a manual install, without touching anything',async()=>{
  await release('v0.3.0',async()=>{
   await write(dev,'apps/control/src/a.ts','export const a=3;\n');
   await write(dev,'package.json',pkg('0.3.0',',\n  "dependencies": {"left-pad": "1.3.0"}'));
  });
  const w=watcher(),status=await w.check();
  expect(status.lastResult).toMatchObject({state:'manual',tag:'v0.3.0'});
  const [record]=await releases();
  expect(record).toMatchObject({proposer:'release',version:'v0.3.0',state:'manual'});
  expect(record!.problems).toEqual([{path:'package.json',reason:expect.stringMatching(/pnpm install/)}]);
  expect(spawned).toEqual([]);
  expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  // Checked again: still the one record, no retry.
  expect((await w.check()).lastResult).toMatchObject({state:'manual'});
  expect(await releases()).toHaveLength(1);
  // Nothing was staged for it, and the owner cannot "approve" it.
  await expect(service.approve(record!.id,{confirm:record!.confirm})).rejects.toMatchObject({status:409});
 },60000);

 it('refuses new migrations, lockfile changes and files outside the managed trees',async()=>{
  await release('v0.4.0',async()=>{
   await write(dev,'packages/db/migrations/0002_two.sql','CREATE TABLE two(id int);\n');
   await write(dev,'pnpm-lock.yaml','lockfileVersion: 9\n');
   await write(dev,'vitest.hosted.config.ts','export default {};\n');
  });
  await watcher().check();
  const [record]=await releases();
  expect(record!.state).toBe('manual');
  expect(record!.problems!.map(problem=>problem.path).sort()).toEqual(['packages/db/migrations/0002_two.sql','pnpm-lock.yaml','vitest.hosted.config.ts']);
  expect(spawned).toEqual([]);
 },60000);

 it('only reports a new tag while automatic upgrades are off, and defers while another upgrade runs',async()=>{
  await release('v0.2.0',async()=>{await write(dev,'apps/control/src/a.ts','export const a=2;\n');});
  const w=watcher();
  await w.setAuto(false);
  expect((await w.status()).auto).toBe(false);
  expect((await w.check()).lastResult).toMatchObject({state:'available',tag:'v0.2.0'});
  expect(await releases()).toEqual([]);
  await w.setAuto(true);
  // An approved agent upgrade is running: the release waits for the next check.
  const path=(await service.agentAction({action:'prepare'}) as {path:string}).path;
  await write(path,'apps/web/src/b.ts','export const b=2;\n');
  const proposal=await service.agentAction({action:'propose',summary:'b를 2로'}) as UpgradeProposal;
  await service.approve(proposal.id,{confirm:proposal.confirm});
  expect((await w.check()).lastResult).toMatchObject({state:'deferred'});
  expect(await releases()).toEqual([]);
 },60000);

 it('leaves an agent proposal waiting for approval: same files defer the release, other files do not, approval still needs the code',async()=>{
  const path=(await service.agentAction({action:'prepare'}) as {path:string}).path;
  await write(path,'apps/control/src/a.ts','export const a="agent";\n');
  const proposal=await service.agentAction({action:'propose',summary:'에이전트 제안'}) as UpgradeProposal;
  await release('v0.2.0',async()=>{await write(dev,'apps/control/src/a.ts','export const a=2;\n');});
  const w=watcher();
  expect((await w.check()).lastResult).toMatchObject({state:'deferred',tag:'v0.2.0'});
  expect(await releases()).toEqual([]);
  expect((await service.list()).find(item=>item.id===proposal.id)?.state).toBe('pending');

  await release('v0.2.1',async()=>{await write(dev,'apps/control/src/a.ts','export const a=1;\n');await write(dev,'apps/web/src/b.ts','export const b=21;\n');});
  expect((await w.check()).lastResult).toMatchObject({state:'applying',tag:'v0.2.1'});
  const [record]=await releases();
  expect(record!.files.map(file=>file.path)).toEqual(['apps/web/src/b.ts']);
  // The agent's proposal is untouched and still needs the owner, with its confirmation code.
  const pending=(await service.list()).find(item=>item.id===proposal.id)!;
  expect(pending.state).toBe('pending');
  expect(spawned.map(entry=>entry.args)).toEqual([['run',record!.id]]);
  await expect(service.approve(proposal.id,{})).rejects.toMatchObject({status:422});
  await expect(service.approve(proposal.id,{confirm:'000000000000'})).rejects.toMatchObject({status:422});
 },90000);

 it('does not try a release again after it was rolled back',async()=>{
  await release('v0.2.0',async()=>{await write(dev,'apps/control/src/a.ts','export const a=2;\n');});
  const w=watcher();await w.check();
  const [record]=await releases();
  const runtime=new Runtime();runtime.health=async()=>{runtime.calls.push('health');if(runtime.calls.filter(call=>call==='health').length===1)throw new Error('not ready');};
  expect((await runUpgrade({privateDir,home:home()} as AppConfig,record!.id,'run',runtime,live)).state).toBe('rolled_back');
  expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  expect((await w.check()).lastResult).toMatchObject({state:'skipped',tag:'v0.2.0'});
  expect(spawned).toHaveLength(1);
 },90000);
});

describe('release routes',()=>{
 it('lets only the owner switch automatic upgrades and start a check, and reports them in the upgrade status',async()=>{
  const base=await mkdtemp(join(tmpdir(),'aos-release-routes-'));
  try{
   const service=new UpgradeService({liveRoot:join(base,'live'),privateDir:base,workspaceRoot:base,spawnRunner:()=>{throw new Error('no runner');}});
   let checks=0;
   const w=new ReleaseWatcher({upgrade:service,liveRoot:join(base,'live'),home:base,privateDir:base,remote:'/nonexistent/remote.git',extract:async()=>undefined,git:async()=>{checks++;return '';}});
   service.attachReleases(()=>w.status());
   let principal:Principal={id:'owner',kind:'owner',permissions:[],prefixes:[]};
   const app=Fastify();
   app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});throw error;});
   registerUpgradeRoutes(app,{upgrade:service,auth:{ownerPrincipal:async()=>principal,requireOwnerMutation:async()=>principal},releases:w});
   const url=await app.listen({host:'127.0.0.1',port:0});
   try{
    const json={'content-type':'application/json'};
    const status=UpgradeStatus.parse(await (await fetch(url+'/api/upgrade')).json());
    expect(status.releases).toMatchObject({auto:true,intervalHours:6,latestTag:null,lastCheckAt:null,remote:'/nonexistent/remote.git'});
    expect((await fetch(url+'/api/upgrade/releases',{method:'PUT',headers:json,body:'{"auto":"yes"}'})).status).toBe(422);
    expect(await (await fetch(url+'/api/upgrade/releases',{method:'PUT',headers:json,body:'{"auto":false}'})).json()).toMatchObject({auto:false});
    expect((await fetch(url+'/api/upgrade/releases/check',{method:'POST',headers:json,body:'{}'})).status).toBe(200);
    await new Promise(resolve=>setTimeout(resolve,50));
    expect(checks).toBe(1);
    expect(UpgradeStatus.parse(await (await fetch(url+'/api/upgrade')).json()).releases).toMatchObject({auto:false,lastResult:{state:'no_tags'}});
    principal={...principal,delegated:true};
    expect((await fetch(url+'/api/upgrade/releases',{method:'PUT',headers:json,body:'{"auto":true}'})).status).toBe(403);
    expect((await fetch(url+'/api/upgrade/releases/check',{method:'POST',headers:json,body:'{}'})).status).toBe(403);
    expect(checks).toBe(1);
   }finally{await app.close();}
  }finally{await rm(base,{recursive:true,force:true});}
 });
});

describe('source install without .git (tar delivery)',()=>{
 it('is not applicable: no timer, no git call, skipped with a reason in the status',async()=>{
  const base=await mkdtemp(join(tmpdir(),'aos-release-nogit-'));
  try{
   await mkdir(join(base,'live'));await writeFile(join(base,'live/package.json'),'{"name":"agent-os","version":"0.1.0"}');
   const service=new UpgradeService({liveRoot:join(base,'live'),privateDir:base,workspaceRoot:base,edition:'linux',installMethod:'source',spawnRunner:()=>{throw new Error('no runner');}});
   const calls:string[][]=[];const errors:unknown[]=[];
   const w=new ReleaseWatcher({upgrade:service,liveRoot:join(base,'live'),home:base,privateDir:base,extract:async()=>undefined,git:async args=>{calls.push([...args]);throw new Error('fatal: not a git repository');},firstCheckDelayMs:5,onError:error=>errors.push(error)});
   w.start();
   expect((await w.status()).nextCheckAt).toBeNull();
   expect(await w.check()).toMatchObject({lastResult:{state:'skipped',message:expect.stringContaining('git 체크아웃이 아니어서')},notApplicable:expect.stringContaining('.git 없음')});
   expect(calls).toEqual([]);expect(errors).toEqual([]);
   w.close();
   await mkdir(join(base,'live/.git'));
   expect((await w.status()).notApplicable).toBeUndefined();
  }finally{await rm(base,{recursive:true,force:true});}
 });
});
