import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {PrivateStore} from '../../apps/control/src/config.ts';
import {AgentVault} from '../../apps/control/src/native-memory.ts';
import {AgentVaultUpdater,compareVersions,inspectArchive,type PausableVault} from '../../apps/control/src/agent-vault-updater.ts';
import {AgentVaultMaintenance} from '../../apps/control/src/agent-vault-maintenance.ts';
import {extractRelease,olderBundle,releaseArchive} from './agent-vault-release-cache.ts';

/*
 * The AgentOS-managed Agent Vault bundle (agent-vault-updater.ts) against real releases: an older bundle (a copy of the one installed
 * here when it is older, else the v1.3.1 archive) in a temporary AgentOS home is updated to v1.5.0 from its real release archive while
 * a live vault client keeps working; a damaged archive and a bundle whose server does not start change nothing; a client that cannot
 * reach the new server puts the old folder back; two backups are kept; rollback works. The owner's bundle and vault are only read.
 */
const target='1.5.0';
const owner={kind:'owner',id:'owner',permissions:['*'],prefixes:[]} as never;
const archive=await releaseArchive(target);
const skipReason='Agent Vault v'+target+' archive unavailable (no network and no cache; set AGENTOS_VAULT_ARCHIVE_1_5_0)';
if(!archive)console.warn('agent-vault-updater.test: '+skipReason);

describe('release bookkeeping',()=>{
 it('orders versions semantically',()=>{
  expect(compareVersions('1.5.0','1.3.1')).toBe(1);
  expect(compareVersions('v1.4.0','1.4.0')).toBe(0);
  expect(compareVersions('1.10.0','1.9.9')).toBe(1);
  expect(compareVersions('1.5.0-rc.1','1.5.0')).toBe(-1);
 });
 it('checks the newest release at most once a day and never throws on failure',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'aos-avu-check-'));
  try{
   const store=new PrivateStore(join(dir,'private'));await store.initialize();
   let now=new Date('2026-12-16T09:00:00Z'),calls=0,fail=false;
   const fetchStub=(async(url:string|URL)=>{
    calls++;
    if(fail)throw new Error('offline');
    expect(String(url)).toContain('/releases/latest');
    return new Response(JSON.stringify({tag_name:'v9.9.9',published_at:'2026-12-15T00:00:00Z',html_url:'https://example.invalid/r',body:'notes'}),{status:200,headers:{'content-type':'application/json'}});
   }) as typeof fetch;
   const notices:string[]=[];
   const updater=new AgentVaultUpdater({home:join(dir,'home'),store,fetch:fetchStub,now:()=>now,notify:text=>{notices.push(text);}});
   expect((await updater.check()).latest?.version).toBe('9.9.9');
   await updater.check();
   expect(calls).toBe(1);
   now=new Date(now.getTime()+25*3600_000);fail=true;
   const state=await updater.check();
   expect(calls).toBe(2);
   expect(state.checkError).toContain('offline');
   expect(state.latest?.version).toBe('9.9.9');
   // cached across instances (the private store)
   const again=new AgentVaultUpdater({home:join(dir,'home'),store,fetch:fetchStub,now:()=>now});
   expect((await again.status()).latest?.tag).toBe('v9.9.9');
   expect(calls).toBe(2);
   // nothing installed: tick neither notifies nor installs by itself
   expect(await updater.tick()).toBe('current');
   expect(notices).toEqual([]);
   expect((await updater.status()).updateAvailable).toBe(true);
   expect(await updater.updateSettings({autoUpdate:'off'})).toEqual({autoUpdate:'off'});
   expect(await updater.tick()).toBe('off');
  }finally{await rm(dir,{recursive:true,force:true});}
 });
});

describe('pausing the vault client around a bundle swap',()=>{
 it('lets a call in progress finish, holds new calls until resume, then reconnects',async()=>{
  const vault=new AgentVault({bundle:'/unused',vaultPath:'/unused',homePath:'/unused'});
  const order:string[]=[];
  let finish!:()=>void;
  const slow=new Promise<void>(resolve=>{finish=resolve;});
  const internals=vault as unknown as {callOnce:(name:string)=>Promise<Record<string,unknown>>};
  internals.callOnce=async name=>{order.push('start '+name);if(name==='slow')await slow;order.push('end '+name);return {};};
  const first=vault.tool('slow');
  await Promise.resolve();
  expect(vault.busy).toBe(1);
  let paused=false;
  const pausing=vault.pause(5_000).then(resume=>{paused=true;return resume;});
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(paused).toBe(false);
  const held=vault.tool('later');
  finish();
  await first;
  const resume=await pausing;
  expect(paused).toBe(true);
  expect(order).toEqual(['start slow','end slow']);
  resume();
  await held;
  expect(order).toEqual(['start slow','end slow','start later','end later']);
 });
 it('gives up (changing nothing) when a call does not finish in time',async()=>{
  const vault=new AgentVault({bundle:'/unused',vaultPath:'/unused',homePath:'/unused'});
  let finish!:()=>void;
  (vault as unknown as {callOnce:()=>Promise<unknown>}).callOnce=()=>new Promise(resolve=>{finish=()=>resolve({});});
  const call=vault.tool('stuck');
  await expect(vault.pause(30)).rejects.toMatchObject({code:'revision_conflict'});
  finish();await call;
  // not held: the next call goes straight through
  (vault as unknown as {callOnce:()=>Promise<unknown>}).callOnce=async()=>({ok:true});
  await expect(vault.tool('next')).resolves.toEqual({ok:true});
 });
});

describe.skipIf(!archive)('updating a real bundle to v'+target+' ('+(archive?'archive cached':skipReason)+')',()=>{
 let dir='',home='',store:PrivateStore,vault:AgentVault,updater:AgentVaultUpdater,from:string|null=null,commit:string|null=null;
 let clock=Date.parse('2026-12-16T09:00:00Z'),originalUmask:number|undefined;
 const tools=()=>join(home,'tools');
 const backups=async()=>(await readdir(tools())).filter(name=>name.startsWith('agent-vault.backup-')).sort();
 const installedVersion=async()=>(JSON.parse(await readFile(join(tools(),'agent-vault','package.json'),'utf8')) as {version:string}).version;

 beforeAll(async()=>{
  // The release subprocess creates storage parents too. Keep the fixture private regardless of the invoking shell.
  originalUmask=process.umask(0o077);
  dir=await mkdtemp(join(tmpdir(),'aos-avu-'));
  home=join(dir,'home');
  from=await olderBundle(join(home,'tools','agent-vault'),target);
  store=new PrivateStore(join(dir,'private'));await store.initialize();
  vault=new AgentVault({bundle:join(home,'tools','agent-vault'),vaultPath:join(home,'native-agent','vault'),homePath:join(home,'native-agent','vault-home')});
  updater=new AgentVaultUpdater({home,store,vault:()=>vault,now:()=>new Date(clock+=60_000),
   fetch:(async()=>{throw new Error('no network in this test');}) as typeof fetch});
  commit=inspectArchive(await readFile(archive!)).commit;
 },120_000);
 afterAll(async()=>{
  try{await vault?.close();if(dir)await rm(dir,{recursive:true,force:true});}
  finally{if(typeof originalUmask==='number')process.umask(originalUmask);}
 });

 it('reads the commit git recorded in the release archive',()=>{
  expect(commit).toMatch(/^[0-9a-f]{40}$/);
 });

 it('updates the older bundle while the vault is in use, keeps the data and reconnects to the new server',async()=>{
  expect(from).not.toBeNull();
  await vault.remember({title:'업데이트 전에 남긴 기억',content:'번들을 바꿔도 vault 데이터는 그대로 남아야 한다.',tags:['update-test']});
  expect(vault.version).toBe(from);
  // A search runs while the update starts: it must finish normally.
  const during=vault.search('업데이트 전에 남긴 기억');
  const job=await updater.apply({archive:archive!,expectCommit:commit!},'owner');
  expect(job).toMatchObject({state:'succeeded',kind:'update',from,to:target});
  expect(job.archive).toMatchObject({commit,bytes:expect.any(Number)});
  expect(job.archive!.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect((await during).some(note=>note.title.includes('업데이트 전에'))).toBe(true);
  expect(await installedVersion()).toBe(target);
  expect(vault.version).toBe(target);
  const listed=await vault.tool('project_list',{});
  expect(Array.isArray(listed.projects)).toBe(true);
  const found=await vault.search('업데이트 전에 남긴 기억');
  expect(found.some(note=>note.kind==='knowledge'&&note.title.includes('업데이트 전에'))).toBe(true);
  expect(await backups()).toEqual(['agent-vault.backup-'+from]);
  const status=await updater.status();
  expect(status.installed).toMatchObject({found:true,version:target,managed:{version:target,commit,sha256:job.archive!.sha256}});
  expect(status.active).toMatchObject({version:target,managedFolder:true});
  expect(status.notes.join(' ')).toContain('임베딩');
 },240_000);

 it('lints the wiki and reads the embedding state through the updated server',async()=>{
  const maintenance=new AgentVaultMaintenance({vault,homePath:join(home,'native-agent','vault-home'),store});
  const lint=await maintenance.wikiLintRun(owner,{});
  expect(lint.counts).toMatchObject({error:expect.any(Number),warn:expect.any(Number),info:expect.any(Number)});
  expect((await maintenance.wikiLintStatus(owner)).last?.auditedAt).toBe(lint.auditedAt);
  const embed=await maintenance.embedStatus(owner);
  expect(embed.embedding).toMatchObject({provider:expect.any(String),coverage:{total:expect.any(Number)}});
 },120_000);

 it('refuses a damaged archive and changes nothing',async()=>{
  const bytes=await readFile(archive!);
  const broken=join(dir,'broken.tar.gz');
  await writeFile(broken,bytes.subarray(0,Math.floor(bytes.length/2)));
  const job=await updater.apply({archive:broken,reinstall:true},'owner');
  expect(job.state).toBe('failed');
  expect(job.detail).toMatch(/손상|잘렸|gzip/);
  expect(await installedVersion()).toBe(target);
  expect(await backups()).toEqual(['agent-vault.backup-'+from]);
  await expect(vault.tool('project_list',{})).resolves.toHaveProperty('projects');
  // an archive of another commit than the tag's
  const wrong=await updater.apply({archive:archive!,reinstall:true,expectCommit:'0'.repeat(40)},'owner');
  expect(wrong).toMatchObject({state:'failed'});
  expect(wrong.detail).toContain('커밋');
 },120_000);

 it('refuses a bundle whose server does not start, before touching the installed one',async()=>{
  const bad=await extractRelease(archive!,dir);
  const pkg=JSON.parse(await readFile(join(bad,'package.json'),'utf8')) as Record<string,unknown>;
  await writeFile(join(bad,'package.json'),JSON.stringify({...pkg,version:'9.0.0'}));
  await writeFile(join(bad,'bin','vault-mcp.mjs'),'process.exit(3);\n');
  const job=await updater.apply({from:bad},'owner');
  expect(job).toMatchObject({state:'failed',to:'9.0.0'});
  expect(job.detail).toContain('시험');
  expect(await installedVersion()).toBe(target);
  expect(await backups()).toEqual(['agent-vault.backup-'+from]);
 },120_000);

 it('puts the old folder back when the live client cannot reach the new server',async()=>{
  const failing:PausableVault={bundle:join(tools(),'agent-vault'),version:null,pause:async()=>()=>undefined,tool:async()=>{throw new Error('connection refused');}};
  const other=new AgentVaultUpdater({home,store,vault:()=>failing,now:()=>new Date(clock+=60_000)});
  const job=await other.apply({archive:archive!,reinstall:true},'owner');
  expect(job.state).toBe('rolled-back');
  expect(job.detail).toContain('되돌렸습니다');
  expect(await installedVersion()).toBe(target);
  expect(JSON.parse(await readFile(join(tools(),'agent-vault','.agentos-managed.json'),'utf8'))).toMatchObject({commit});
  expect(await backups()).toEqual(['agent-vault.backup-'+from]);
 },120_000);

 it('keeps the two newest backups and rolls back to the newest',async()=>{
  for(let round=0;round<2;round++)expect(await updater.apply({archive:archive!,reinstall:true},'owner')).toMatchObject({state:'succeeded'});
  const kept=await backups();
  expect(kept).toHaveLength(2);
  expect(kept.every(name=>name.startsWith('agent-vault.backup-'+target))).toBe(true);
  const job=await updater.rollback('owner');
  expect(job).toMatchObject({state:'succeeded',kind:'rollback',to:target});
  expect(await installedVersion()).toBe(target);
  expect(vault.version).toBe(target);
  expect(await backups()).toHaveLength(2);
  await expect(vault.tool('project_list',{})).resolves.toHaveProperty('projects');
 },360_000);

 it('installs into a home that has no bundle yet',async()=>{
  const fresh=join(dir,'fresh-home');
  const installer=new AgentVaultUpdater({home:fresh,store,vault:()=>undefined});
  const job=await installer.apply({archive:archive!},'owner');
  expect(job).toMatchObject({state:'succeeded',kind:'install',from:null,to:target});
  const status=await installer.status();
  expect(status.installed).toMatchObject({found:true,version:target});
  expect(status.restartNeeded).toBe(true);
  expect(status.backups).toEqual([]);
 },120_000);
});
