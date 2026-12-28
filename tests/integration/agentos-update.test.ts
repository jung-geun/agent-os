import {existsSync} from 'node:fs';
import {execFile,spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME,hostPackagePlatform,type PackageManifest} from '@agent-os/contracts/npm-package';
import {hashTree} from '../../scripts/build-npm-package.ts';
import {packageCommand,type CommandRunner,type ServiceControl} from '../../scripts/agentos-cli/update.ts';
import {readCurrent,readState,reconcileReadyRelease,releaseRoot,writeState,writeUpdateSettings} from '../../scripts/agentos-cli/package-release.ts';
import {migrationPlan} from '../../scripts/agentos-cli/package-migrate.ts';
import {compareSemver,verifyIntegrity,type FetchLike} from '../../apps/control/src/package-registry.ts';
import {PackageUpdateWatcher,packageUpdateSettingRows} from '../../apps/control/src/package-update.ts';
import {UpgradeService} from '../../apps/control/src/upgrade.ts';
import {UpdateProgressRecorder,progressIdVariable,readProgressFile,updateProgressView} from '../../apps/control/src/update-progress.ts';
import type {GenerationLine} from '../../scripts/agentos-cli/zero-downtime.ts';

/*
 * `agentos update` against a fake registry (packument + tarballs with integrity), a fake npm (lays the prepared release out like
 * `npm install -g --prefix`) and fake services: check, apply with stop → snapshot → switch → start → health, automatic rollback of
 * a broken release (database snapshot restored), --rollback, channels, status, pruning, integrity refusal; plus the migrate
 * dry-run, Control's daily check and settings rows, and agentos_upgrade refusing on an npm install.
 */

const sha512=(bytes:Buffer|string)=>'sha512-'+createHash('sha512').update(bytes).digest('base64');
const sha256=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');

async function fixturePackage(dir:string,version:string){
 await mkdir(join(dir,'bin'),{recursive:true});await mkdir(join(dir,'scripts'),{recursive:true});
 await writeFile(join(dir,'bin','agentos.mjs'),'// launcher '+version+'\n');
 await writeFile(join(dir,'scripts','agentos.ts'),'export const version='+JSON.stringify(version)+';\n');
 const packageText=JSON.stringify({name:PACKAGE_NAME,version,type:'module',bin:{agentos:'bin/agentos.mjs'}},null,2)+'\n';
 await writeFile(join(dir,'package.json'),packageText);
 const manifest:PackageManifest={format:PACKAGE_MANIFEST_FORMAT,name:PACKAGE_NAME,version,builtAt:new Date().toISOString(),sourceHash:'0'.repeat(64),node:'>=24',packageJson:sha256(packageText),platforms:[],files:await hashTree(dir)};
 await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
}

// Whole updates with real files and health waits of a second or more: near five seconds on a busy machine.
vi.setConfig({testTimeout:30_000});

describe('agentos update',()=>{
 let base:string,home:string,fixtures:string,out:string[],err:string[],calls:string[],tags:Record<string,string>,healthyVersions:Set<string>,running:boolean,tampered:Set<string>,unpublished:boolean,github:Map<string,Buffer|object>,githubCalls:{url:string;auth:boolean}[];
 const versions=['0.1.0-test.1','0.1.0-test.2','0.1.0-test.3','0.1.0-test.4'];
 const tarballBytes=(version:string)=>Buffer.from('tarball of '+version);
 const fakeFetch:FetchLike=async(url,init)=>{
  // GitHub releases (release-bundle installs): https://api.github.test/repos/<repo>/releases/latest and the asset URLs.
  if(url.includes('github.test')){
   githubCalls.push({url,auth:Boolean(init?.headers?.authorization)});
   const value=github.get(url);
   if(!value)return {ok:false,status:404,json:async()=>({}),arrayBuffer:async()=>new ArrayBuffer(0)};
   const bytes=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));
   return {ok:true,status:200,json:async()=>JSON.parse(bytes.toString('utf8')),arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length) as ArrayBuffer};
  }
  if(url.endsWith('/'+PACKAGE_NAME.replace('/','%2f'))&&unpublished)return {ok:false,status:404,json:async()=>({}),arrayBuffer:async()=>new ArrayBuffer(0)};
  if(url.endsWith('/'+PACKAGE_NAME.replace('/','%2f')))return {ok:true,status:200,json:async()=>({name:PACKAGE_NAME,'dist-tags':tags,versions:Object.fromEntries(versions.map(version=>[version,{version,dist:{tarball:'https://registry.test/'+version+'.tgz',integrity:sha512(tarballBytes(version)+(tampered.has(version)?'x':''))}}]))}),arrayBuffer:async()=>new ArrayBuffer(0)};
  const version=/\/([^/]+)\.tgz$/.exec(url)?.[1];
  if(version)return {ok:true,status:200,json:async()=>({}),arrayBuffer:async()=>{const bytes=tarballBytes(version);return bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length) as ArrayBuffer;}};
  return {ok:false,status:404,json:async()=>({}),arrayBuffer:async()=>new ArrayBuffer(0)};
 };
 const fakeRun:CommandRunner=async(program,args)=>{
  if(args[0]==='install'){
   // npm install --global --prefix <staging> <tarball> …: the tarball's bytes name the version; lay out the prepared package.
   const prefix=args[args.indexOf('--prefix')+1]!,tarball=args[args.indexOf('--prefix')+2]!;
   const version=/tarball of (.+)$/.exec(await readFile(tarball,'utf8'))![1]!;
   calls.push('npm install '+version);
   await cp(join(fixtures,version),join(prefix,'lib','node_modules',...PACKAGE_NAME.split('/')),{recursive:true});
   return {code:0,stdout:'',stderr:''};
  }
  // tar (release bundles) really runs.
  if(program==='tar')return await new Promise(done=>execFile('tar',args,(error,stdout,stderr)=>done({code:error?1:0,stdout,stderr})));
  if(args.includes('package')&&args.includes('verify')){calls.push('verify '+/releases\/([^/]+)/.exec(args[0]!)?.[1]);return {code:0,stdout:'{"ok":true}',stderr:''};}
  calls.push([program,...args].join(' '));
  return {code:0,stdout:'',stderr:''};
 };
 const versionOf=(root:string)=>/releases\/([^/]+)\//.exec(root+'/')?.[1]??root;
 const services:ServiceControl={
  running:async()=>running,
  stop:async root=>{calls.push('stop '+versionOf(root));running=false;},
  start:async root=>{calls.push('start '+versionOf(root));running=true;
   // A release that migrates the database on start (the snapshot must be put back when it fails).
   if(versionOf(root)==='0.1.0-test.3')await writeFile(join(home,'private','agent-os.db'),'migrated by test.3');},
  healthy:async()=>{const current=await readCurrent(home);const ok=Boolean(current&&healthyVersions.has(current.version));calls.push('health '+(ok?'ok':'fail'));return {ok,detail:ok?'200':'503'};},
 };
 const io=()=>({out:(text:string)=>out.push(text),err:(text:string)=>err.push(text),tty:false});
 // Fake services do not start OS processes; storage-releases.test.ts checks process discovery with a real child.
 const readUse=async()=>()=>false;
 const agentos=async(...args:string[])=>{const root=await realpath(join(home,'current'));return packageCommand(args,{home,root,io:io(),fetch:fakeFetch,run:fakeRun,services,readReleaseUse:readUse,env:{...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm'}});};

 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-update-'));home=join(base,'home');fixtures=join(base,'fixtures');
  out=[];err=[];calls=[];tags={latest:'0.1.0-test.2',beta:'0.1.0-test.4'};healthyVersions=new Set(['0.1.0-test.1','0.1.0-test.2','0.1.0-test.4']);running=true;tampered=new Set();unpublished=false;github=new Map();githubCalls=[];
  for(const version of versions)await fixturePackage(join(fixtures,version),version);
  // Installed: test.1 as <home>/current, with a database.
  await cp(join(fixtures,'0.1.0-test.1'),releaseRoot(home,'0.1.0-test.1',PACKAGE_NAME),{recursive:true});
  await symlink(join('releases','0.1.0-test.1','lib','node_modules',...PACKAGE_NAME.split('/')),join(home,'current'));
  await mkdir(join(home,'private'),{recursive:true,mode:0o700});await writeFile(join(home,'private','agent-os.db'),'data of test.1',{mode:0o600});
  await writeState(home,{...await readState(home),current:versions[0]!,successfulRuns:[versions[0]!]});
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

 it('tarsus: update and rollback direct interrupted rescue to the independent launcher',async()=>{
  await mkdir(join(home,'rescue'));await writeFile(join(home,'rescue','interrupted.json'),'{');
  for(const args of [['update'],['update','rollback','--yes']]){
   expect(await agentos(...args)).toBe(1);
   expect(err.at(-1)).toContain('agentos rescue');
   expect((await readCurrent(home))?.version).toBe(versions[0]);
   expect(await readFile(join(home,'private','agent-os.db'),'utf8')).toBe('data of test.1');
  }
  expect(calls).toEqual([]);
 });

 it('--check only reports, and up to date is up to date',async()=>{
  expect(await agentos('update','--check')).toBe(0);
  expect(out.join('\n')).toContain('0.1.0-test.1 → 0.1.0-test.2');
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  expect(calls).toEqual([]);
  expect(await readState(home)).toMatchObject({registry:'https://registry.test/',latest:{channel:'stable',version:'0.1.0-test.2'}});
  tags.latest='0.1.0-test.1';out=[];
  expect(await agentos('update','--check')).toBe(0);
  expect(out.join('\n')).toContain('최신입니다');
 });

 it('applies: download (integrity) → npm → self-check → stop old → snapshot → switch → start new → health',async()=>{
  expect(await agentos('update')).toBe(1);// not a terminal and no --yes
  expect(err.join('\n')).toContain('--yes');
  expect(await agentos('update','--yes')).toBe(0);
  expect(calls).toEqual(['npm install 0.1.0-test.2','verify 0.1.0-test.2.staging-'+process.pid,'stop 0.1.0-test.1','start 0.1.0-test.2','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(await readState(home)).toMatchObject({current:'0.1.0-test.2',previous:'0.1.0-test.1',last:{from:'0.1.0-test.1',to:'0.1.0-test.2',outcome:'succeeded'}});
  const backups=await readdir(join(home,'private','update-backups'));
  expect(backups).toHaveLength(1);
  expect(await readFile(join(home,'private','update-backups',backups[0]!,'agent-os.db'),'utf8')).toBe('data of test.1');
  expect(await lstat(join(home,'releases','0.1.0-test.2.staging-'+process.pid)).then(()=>true,()=>false)).toBe(false);
 });

 const tuiDeps=async(fetch:FetchLike=fakeFetch)=>({home,root:await realpath(join(home,'current')),io:io(),fetch,run:fakeRun,services,readReleaseUse:readUse,env:{...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm'}});
 it('TUI startup applies the update and execs the new launcher with the original arguments once',async()=>{
  const {restartUpdatedTui}=await import('../../scripts/agentos-cli/tui-start.ts');
  const deps=await tuiDeps(),exec=vi.fn(),argv=['tui','settings','--home',home];
  expect(await restartUpdatedTui(argv,deps,{exec})).toBe(true);
  expect(exec).toHaveBeenCalledOnce();
  const [file,args,env]=exec.mock.calls[0]!;
  expect(file).toBe(process.execPath);expect(args).toEqual([process.execPath,join(home,'current','bin','agentos.mjs'),...argv]);
  expect((await readCurrent(home))?.version).toBe(versions[1]);
  expect(calls).toContain('health ok');
  tags.latest=versions[2]!;
  expect(await restartUpdatedTui(argv,{...await tuiDeps(),env},{exec})).toBe(false);
  expect(exec).toHaveBeenCalledOnce();
 });
 it('TUI startup opens after a slow or offline release source with one notice',async()=>{
  const offline:FetchLike=async(_url,init)=>await new Promise((_ok,reject)=>{const timer=setTimeout(()=>reject(new Error('no deadline')),5_000);init?.signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(init.signal?.reason);},{once:true});});
  const {updateAtTuiStart}=await import('../../scripts/agentos-cli/update.ts');
  expect(await updateAtTuiStart(await tuiDeps(offline),25)).toBe(false);
  expect(out).toEqual([]);expect(err).toEqual([expect.stringContaining('지금 버전으로 TUI')]);expect(calls).toEqual([]);
 });
 it('TUI startup defers instead of stopping a running job when no generation switch is possible',async()=>{
  const {DatabaseSync}=await import('node:sqlite'),{updateAtTuiStart}=await import('../../scripts/agentos-cli/update.ts');
  const path=join(home,'private','agent-os.db');await rm(path);
  const db=new DatabaseSync(path);
  db.exec("CREATE TABLE native_runs(id text,state text); INSERT INTO native_runs VALUES('r1','running');");db.close();
  await writeUpdateSettings(home,{zeroDowntime:'off'});
  expect(await updateAtTuiStart(await tuiDeps())).toBe(false);
  expect(out.join(' ')).toContain('자동 적용을 미뤘습니다');expect(calls).toEqual([]);
 });
 it('TUI setting off does not look at the source or change update.auto',async()=>{
  const {updateAtTuiStart}=await import('../../scripts/agentos-cli/update.ts');
  await writeUpdateSettings(home,{onTui:false,auto:'download'});
  const fetch=vi.fn(fakeFetch);
  expect(await updateAtTuiStart(await tuiDeps(fetch))).toBe(false);
  expect(fetch).not.toHaveBeenCalled();expect(out).toEqual([]);expect(err).toEqual([]);
  expect(JSON.parse(await readFile(join(home,'private','package-update-settings.json'),'utf8'))).toMatchObject({onTui:false,auto:'download'});
 });
 it('TUI leaves source and containers alone',async()=>{
  const {updateAtTuiStart}=await import('../../scripts/agentos-cli/update.ts');
  const fetch=vi.fn(fakeFetch),deps=await tuiDeps(fetch);
  for(const method of ['source','container'])expect(await updateAtTuiStart({...deps,env:{...deps.env,AGENTOS_INSTALL_METHOD:method}})).toBe(false);
  expect(fetch).not.toHaveBeenCalled();expect(out).toEqual([]);expect(err).toEqual([]);
 });
 it('update status shows the last independent rescue result',async()=>{
  await mkdir(join(home,'rescue'));
  const line='2026-12-27T00:00:00.000Z 복구 완료: 0.1.60 → 0.1.61';
  await writeFile(join(home,'rescue','last.json'),JSON.stringify({line}));
  expect(await agentos('update','status','--json')).toBe(0);
  expect(JSON.parse(out.join('')).rescue).toBe(line);
 });
 it('TUI skips a version rolled back twice, still tries a newer release, and never downgrades',async()=>{
  const {updateAtTuiStart}=await import('../../scripts/agentos-cli/update.ts');
  const state=await readState(home);
  await writeState(home,{...state,rolledBack:{[versions[1]!]:2}});
  expect(await updateAtTuiStart(await tuiDeps())).toBe(false);expect(calls).toEqual([]);
  tags.latest=versions[3]!;healthyVersions.add(versions[3]!);
  expect(await updateAtTuiStart(await tuiDeps())).toBe(true);
  tags.latest=versions[0]!;
  expect(await updateAtTuiStart(await tuiDeps())).toBe(false);
  expect((await readCurrent(home))?.version).toBe(versions[3]);
 });

 it('a stop that fails changes nothing and opens admission again; a pause the owner set before stays; a failed reopening says what to do',async()=>{
  const pause=join(home,'private','operator-paused'),stop=services.stop;let reopen=true;
  // Like `agentos down`: the pause is written first, then the stop times out.
  services.stop=async root=>{calls.push('stop '+versionOf(root));await writeFile(pause,'down');throw new Error('The operation was aborted due to timeout');};
  services.resume=async root=>{calls.push('resume '+versionOf(root));if(!reopen)throw new Error('no answer');await rm(pause);};
  try{
   expect(await agentos('update','--yes')).not.toBe(0);
   expect(calls.slice(-2)).toEqual(['stop 0.1.0-test.1','resume 0.1.0-test.1']);expect(existsSync(pause)).toBe(false);
   expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');expect(err.join('\n')).toContain('서비스는 다시 작업을 받습니다');
   expect((await readState(home)).last).toMatchObject({outcome:'failed'});
   reopen=false;err=[];expect(await agentos('update','--yes')).not.toBe(0);expect(err.join('\n')).toContain('agentos up');
   // Now a pause is there before the update: not ours to lift.
   calls=[];err=[];expect(await agentos('update','--yes')).not.toBe(0);expect(calls.some(call=>call.startsWith('resume'))).toBe(false);expect(existsSync(pause)).toBe(true);
  }finally{services.stop=stop;delete services.resume;}
 });

 it('rolls back a release that fails its health check, restores the database snapshot, and does not offer it twice',async()=>{
  await agentos('update','--yes');
  tags.latest='0.1.0-test.3';calls=[];out=[];err=[];
  expect(await agentos('update','--yes','--health-timeout','1')).toBe(1);
  expect(calls).toEqual(['npm install 0.1.0-test.3','verify 0.1.0-test.3.staging-'+process.pid,'stop 0.1.0-test.2','start 0.1.0-test.3','health fail','stop 0.1.0-test.3','start 0.1.0-test.2','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(await readFile(join(home,'private','agent-os.db'),'utf8')).toBe('data of test.1');
  expect(err.join('\n')).toContain('되돌립니다');
  expect(out.join('\n')).toContain('되돌림 완료');
  const state=await readState(home);
  expect(state).toMatchObject({current:'0.1.0-test.2',rolledBack:{'0.1.0-test.3':1},last:{outcome:'rolled_back',to:'0.1.0-test.3'}});
  // The failed database is kept beside the snapshot.
  const snapshot=(await readdir(join(home,'private','update-backups'))).sort().at(-1)!;
  expect(await readFile(join(home,'private','update-backups',snapshot,'after-failed-update','agent-os.db'),'utf8')).toBe('migrated by test.3');
  // A second failure → automatic offers skip it; an explicit --version still may.
  await agentos('update','--yes','--health-timeout','1');
  calls=[];out=[];
  expect(await agentos('update','--yes')).toBe(0);
  expect(out.join('\n')).toContain('두 번 되돌려져서');
  expect(calls).toEqual([]);
 });

 it('--rollback goes back to the previous release; status tells current, previous, channel and service',async()=>{
  await agentos('update','--yes');calls=[];out=[];
  expect(await agentos('update','--rollback','--yes')).toBe(0);
  // Going back takes the same path as an update: the kept release is verified before anything stops, then switched and health-checked.
  expect(calls).toEqual(['verify 0.1.0-test.1','stop 0.1.0-test.2','start 0.1.0-test.1','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  out=[];
  expect(await agentos('update','status','--json')).toBe(0);
  const status=JSON.parse(out.join('\n')) as Record<string,unknown>;
  expect(status).toMatchObject({installMethod:'npm',current:{version:'0.1.0-test.1'},previous:null,channel:'stable',distTag:'latest',auto:'check',releases:['0.1.0-test.1']});
 });

 const diskVersions=async()=>(await readdir(join(home,'releases'))).sort();
 it('keeps only current and the last successful release; expires staging and download leftovers',async()=>{
  await mkdir(join(home,'releases','0.0.1.staging-2147483647'));
  await mkdir(join(home,'releases','0.0.2.staging-'+process.pid));
  const cache=join(home,'update','cache');await mkdir(cache);
  await writeFile(join(cache,'agentos-0.0.1-linux-x64.tar.gz'),'superseded');
  await writeFile(join(cache,'unrelated.txt'),'leave alone');
  await writeFile(join(home,'private','agentos-0.0.1-linux-x64.tar.gz'),'outside cache');
  expect(await agentos('update','--yes')).toBe(0);
  expect(await agentos('update','--version',versions[2]!,'--yes','--health-timeout','1')).toBe(1);
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect(await diskVersions()).toEqual(['0.0.2.staging-'+process.pid,versions[1],versions[3]]);
  expect(await readdir(cache)).toEqual(['unrelated.txt']);
  expect(await readFile(join(home,'private','agentos-0.0.1-linux-x64.tar.gz'),'utf8')).toBe('outside cache');
  expect(await readState(home)).toMatchObject({previous:versions[1]});
  expect(JSON.parse(await readFile(join(home,'private','package-update-settings.json'),'utf8'))).toMatchObject({channel:'beta'});
 });

 it('honors a stored 3 even though that was the former default',async()=>{
  await writeUpdateSettings(home,{keepReleases:3});
  expect(await agentos('update','--yes')).toBe(0);
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect(await diskVersions()).toEqual([versions[0],versions[1],versions[3]]);
  expect(JSON.parse(await readFile(join(home,'private','package-update-settings.json'),'utf8')).keepReleases).toBe(3);
 });

 it('does not guess a rollback target from a legacy previous value or install time',async()=>{
  const staged=versions[1]!;
  await cp(join(fixtures,staged),releaseRoot(home,staged,PACKAGE_NAME),{recursive:true});
  await writeState(home,{...await readState(home),previous:staged,successfulRuns:[]});
  out=[];expect(await agentos('update','list','--offline','--json')).toBe(0);
  expect(JSON.parse(out.join('\n'))).toMatchObject({previous:null,rollbackTarget:null});
  expect(await agentos('update','rollback','--yes')).toBe(1);
  expect(calls).toEqual([]);
 });

 it('keeps an unconsumed verified future download, but clears it when superseded',async()=>{
  const cache=join(home,'update','cache');await mkdir(cache);
  const future=join(cache,'agentos-ai-agentos-'+versions[3]+'.tgz');
  await writeFile(future,tarballBytes(versions[3]!));
  await writeState(home,{...await readState(home),downloaded:{version:versions[3]!,tarball:future,integrity:sha512(tarballBytes(versions[3]!))}});
  expect(await agentos('update','--yes')).toBe(0);
  expect(await readdir(cache)).toEqual([future.split('/').at(-1)]);
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect(await readdir(cache)).toEqual([]);
  expect((await readState(home)).downloaded).toBeNull();
 });

 it('does not promote an offline switch into successful history until Control is ready',async()=>{
  running=false;
  expect(await agentos('update','--yes')).toBe(0);
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect(await diskVersions()).toEqual([versions[0],versions[3]]);
  expect(await readState(home)).toMatchObject({current:versions[3],previous:versions[0],successfulRuns:[versions[0]],last:{outcome:'checked'}});
  const ready=(await readCurrent(home))!.root;
  expect(await reconcileReadyRelease(home,join(base,'other-release'),{readUse})).toBe(false);
  expect(await reconcileReadyRelease(home,ready,{readUse})).toBe(true);
  expect(await readState(home)).toMatchObject({successfulRuns:[versions[3],versions[0]],last:{outcome:'succeeded'}});
 });

 it('pins every draining release until the supervisor removes its record, then frees the extra slots',async()=>{
  const active=(await readCurrent(home))!;
  for(const version of versions.slice(1))await cp(join(fixtures,version),releaseRoot(home,version,PACKAGE_NAME),{recursive:true});
  const generation=(version:string,i:number)=>({version,id:'g-'+i,root:releaseRoot(home,version,PACKAGE_NAME),port:4311+i,pid:process.pid});
  const record=async(draining:string[])=>await writeFile(join(home,'private','generations.json'),JSON.stringify({format:1,active:generation(active.version,0),
   draining:draining.map((version,i)=>({...generation(version,i+1),drainStartedAt:new Date().toISOString()})),updatedAt:new Date().toISOString()}));
  await record([versions[1]!,versions[2]!]);
  await reconcileReadyRelease(home,active.root,{readUse});
  expect(await diskVersions()).toEqual(versions.slice(0,3));
  await record([versions[2]!]);
  await reconcileReadyRelease(home,active.root,{readUse});
  expect(await diskVersions()).toEqual([versions[0],versions[2]]);
  await record([]);
  await reconcileReadyRelease(home,active.root,{readUse});
  expect(await diskVersions()).toEqual([versions[0]]);
 });

 it('tarsus-live-release-pins: protects the supervisor behind current and a generation whose physical root differs from its version field',async()=>{
  const active=(await readCurrent(home))!;
  const [supervisorVersion,generationVersion,unused]=versions.slice(1) as [string,string,string];
  for(const version of [supervisorVersion,generationVersion,unused])await cp(join(fixtures,version),releaseRoot(home,version,PACKAGE_NAME),{recursive:true});
  const oldRoot=releaseRoot(home,supervisorVersion,PACKAGE_NAME);
  const proc=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{cwd:oldRoot,stdio:'ignore'});
  const exit=new Promise(resolve=>proc.once('exit',resolve));
  try{
   const entry=join(home,'current','scripts','agent-os.ts');
   // A versioned executable in the record does not identify the release containing the JS entry.
   const executable=join(releaseRoot(home,generationVersion,PACKAGE_NAME),'node');
   await writeFile(join(home,'private','supervisor-process.json'),JSON.stringify({pid:proc.pid,home,entry,executable,command:executable+' '+entry}),{mode:0o600});
   await writeFile(join(home,'private','generations.json'),JSON.stringify({format:1,active:null,draining:[{id:'draining',version:active.version,root:releaseRoot(home,generationVersion,PACKAGE_NAME),port:4312,pid:process.pid,drainStartedAt:new Date().toISOString()}],updatedAt:new Date().toISOString()}));
   await reconcileReadyRelease(home,active.root,{readUse});
   expect(await diskVersions()).toEqual([active.version,supervisorVersion,generationVersion]);
  }finally{proc.kill();await exit;}
  await rm(join(home,'private','generations.json'));
  await reconcileReadyRelease(home,active.root,{readUse});
  expect(await diskVersions()).toEqual([active.version]);
 });

 it('tarsus-live-release-reinstall: refuses to replace a release hosting the bridge',async()=>{
  const version=versions[1]!,root=releaseRoot(home,version,PACKAGE_NAME);
  await cp(join(fixtures,version),root,{recursive:true});
  const marker=join(root,'live-bridge-marker');await writeFile(marker,'keep');
  const entry=join(root,'.build','host-bridge','host-bridge');
  await writeFile(join(home,'private','host-bridge-process.json'),JSON.stringify({pid:process.pid,home,entry,executable:entry,command:entry+' --agent-os-home '+home}),{mode:0o600});
  expect(await agentos('update','--yes','--json')).toBe(3);
  expect(JSON.parse(out.at(-1)!)).toMatchObject({state:'deferred',reason:'release_in_use',version});
  expect(await readFile(marker,'utf8')).toBe('keep');
  expect((await readCurrent(home))?.version).toBe(versions[0]);
 });

 it('downloads a pruned npm version, blocks it for breaking DB changes, then permits an additive migration',async()=>{
  expect(await agentos('update','--yes')).toBe(0);
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect(await diskVersions()).toEqual([versions[1],versions[3]]);
  const migrations=join(releaseRoot(home,versions[3]!,PACKAGE_NAME),'packages','db','migrations');await mkdir(migrations,{recursive:true});
  const migration=join(migrations,'0099_change.sql');await writeFile(migration,'ALTER TABLE a DROP COLUMN x;');
  const {DatabaseSync}=await import('node:sqlite');
  const path=join(home,'private','agent-os.db');await rm(path);
  const db=new DatabaseSync(path);db.exec("CREATE TABLE aos_migrations(name text); INSERT INTO aos_migrations VALUES('0099_change.sql');");db.close();
  const before=await readFile(path);
  calls=[];
  expect(await agentos('update','apply','--version',versions[0]!,'--yes')).toBe(1);
  expect(err.join('\n')).toContain('0099_change.sql');expect(err.join('\n')).toContain('agentos update list --limit 30');expect(err.join('\n')).toContain('agentos update apply --version <중간버전>');
  expect(calls).toEqual(['npm install '+versions[0], 'verify '+versions[0]+'.staging-'+process.pid]);
  expect(await diskVersions()).toEqual([versions[1],versions[3]]);
  await writeFile(migration,'-- aos:compat expand\nCREATE TABLE a(x);');
  calls=[];
  expect(await agentos('update','apply','--version',versions[0]!,'--yes')).toBe(0);
  expect(calls).toContain('npm install '+versions[0]);
  expect((await readCurrent(home))?.version).toBe(versions[0]);
  expect(await readFile(path)).toEqual(before);
 });

 it('refuses a tarball that does not match the registry integrity, and changes nothing',async()=>{
  tampered.add('0.1.0-test.2');
  expect(await agentos('update','--yes')).toBe(1);
  expect(err.join('\n')).toContain('integrity');
  expect(calls).toEqual([]);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
 });

 it('--version X uses a release install.sh already unpacked in <home>/releases (no registry, no npm), checked in place',async()=>{
  await cp(join(fixtures,'0.1.0-test.3'),releaseRoot(home,'0.1.0-test.3',PACKAGE_NAME),{recursive:true});
  await writeFile(join(home,'releases','0.1.0-test.3','bundle.json'),'{}');
  healthyVersions.add('0.1.0-test.3');
  const fetched:string[]=[];
  const root=await realpath(join(home,'current'));
  expect(await packageCommand(['update','--version','0.1.0-test.3','--yes'],{home,root,io:io(),fetch:async(url,init)=>{fetched.push(url);return fakeFetch(url,init);},run:fakeRun,services,env:{...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm'}})).toBe(0);
  expect(fetched).toEqual([]);
  expect(calls).toEqual(['verify 0.1.0-test.3','stop 0.1.0-test.1','start 0.1.0-test.3','health ok']);
  expect(out.join('\n')).toContain('이미 받아 둔 0.1.0-test.3');
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.3');
 });

 it('--bundle FILE installs a release bundle without npm; refuses another platform; a bundle install without a registry package says how to update',async()=>{
  const platform=hostPackagePlatform();
  if(!platform)return;
  const makeBundle=async(version:string,forPlatform:string)=>{
   const top='agentos-'+version+'-'+forPlatform,dir=join(base,'bundles',top);
   await cp(join(fixtures,version),join(dir,'lib','node_modules',...PACKAGE_NAME.split('/')),{recursive:true});
   await writeFile(join(dir,'bundle.json'),JSON.stringify({format:'agentos-bundle/1',name:PACKAGE_NAME,version,platform:forPlatform}));
   const file=join(base,top+'.tar.gz');
   await new Promise((done,fail)=>execFile('tar',['-czf',file,'-C',join(base,'bundles'),top],error=>error?fail(error):done(null)));
   return file;
  };
  const other=platform==='linux-x64'?'linux-arm64':'linux-x64';
  expect(await agentos('update','--bundle',await makeBundle('0.1.0-test.2',other),'--yes')).toBe(1);
  expect(err.join('\n')).toContain(other+'용');
  calls=[];err=[];
  expect(await agentos('update','--bundle',await makeBundle('0.1.0-test.2',platform),'--yes')).toBe(0);
  expect(calls.filter(call=>!call.startsWith('tar '))).toEqual(['verify 0.1.0-test.2.staging-'+process.pid,'stop 0.1.0-test.1','start 0.1.0-test.2','health ok']);
  expect(calls.some(call=>call.startsWith('npm')||call.includes(' install '))).toBe(false);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(await lstat(join(home,'releases','0.1.0-test.2','bundle.json')).then(()=>true,()=>false)).toBe(true);
  // This install came from a bundle and the package is not on the registry: the error names install.sh.
  unpublished=true;err=[];
  expect(await agentos('update','--check')).toBe(1);
  expect(err.join('\n')).toContain('install.sh');
 });

 /** A release bundle file of a fixture version (agentos-<v>-<platform>.tar.gz with bundle.json), optionally with extra files. */
 const bundleFile=async(version:string,platform:string,extra:Record<string,string>={})=>{
  const top='agentos-'+version+'-'+platform,dir=join(base,'bundles',top),root=join(dir,'lib','node_modules',...PACKAGE_NAME.split('/'));
  await rm(dir,{recursive:true,force:true});
  await cp(join(fixtures,version),root,{recursive:true});
  // Extra files (a new migration): written first, then the manifest is made again over the whole tree.
  if(Object.keys(extra).length){for(const [path,text] of Object.entries(extra)){await mkdir(join(root,path,'..'),{recursive:true});await writeFile(join(root,path),text);}await rm(join(root,'manifest.json'));await fixturePackage(root,version);}
  await writeFile(join(dir,'bundle.json'),JSON.stringify({format:'agentos-bundle/1',name:PACKAGE_NAME,version,platform}));
  const file=join(base,'out',top+'.tar.gz');await mkdir(join(base,'out'),{recursive:true});
  await new Promise((done,fail)=>execFile('tar',['-czf',file,'-C',join(base,'bundles'),top],error=>error?fail(error):done(null)));
  return file;
 };
 /** Publishes `version` as the latest GitHub release of the fake API with this platform's bundle and SHA256SUMS. */
 const publishRelease=async(version:string,platform:string,options:{tamper?:boolean;extra?:Record<string,string>}={})=>{
  const file=await bundleFile(version,platform,options.extra),name=file.split('/').at(-1)!,bytes=await readFile(file);
  const api='https://api.github.test/repos/jung-geun/agent-os',dl='https://github.test/jung-geun/agent-os/releases/download/v'+version+'/';
  const metadata={tag_name:'v'+version,draft:false,prerelease:false,assets:[{name,url:api+'/releases/assets/1',browser_download_url:dl+name},{name:'SHA256SUMS',url:api+'/releases/assets/2',browser_download_url:dl+'SHA256SUMS'}]};
  github.set(api+'/releases/latest',metadata);github.set(api+'/releases/tags/v'+version,metadata);
  github.set(dl+name,options.tamper?Buffer.concat([bytes,Buffer.from('x')]):bytes);
  github.set(dl+'SHA256SUMS',Buffer.from(sha256(bytes)+'  '+name+'\n'+'0'.repeat(64)+'  agentos-'+version+'-other.tar.gz\n'));
 };
 const markBundleInstall=async(version:string)=>{await writeFile(join(home,'releases',version,'bundle.json'),JSON.stringify({format:'agentos-bundle/1',name:PACKAGE_NAME,version,platform:hostPackagePlatform()}));};
 const githubEnv={AGENTOS_GITHUB_API:'https://api.github.test'};

 it('a release-bundle install follows GitHub releases: check, download checked against SHA256SUMS, apply, and new migrations are announced',async()=>{
  const platform=hostPackagePlatform();
  if(!platform)return;
  await markBundleInstall('0.1.0-test.1');
  // The npm registry is never asked: the package is not published there.
  unpublished=true;
  await publishRelease('0.1.0-test.2',platform,{extra:{'packages/db/migrations/0002_new.sql':'CREATE TABLE b(y);\n'}});
  const run=async(...args:string[])=>packageCommand(args,{home,root:await realpath(join(home,'current')),io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...process.env,...githubEnv,AGENTOS_INSTALL_METHOD:'npm',GH_TOKEN:'',GITHUB_TOKEN:''}});
  expect(await run('update','--check')).toBe(0);
  expect(out.join('\n')).toContain('0.1.0-test.1 → 0.1.0-test.2');
  expect(githubCalls.map(call=>call.url)).toEqual(['https://api.github.test/repos/jung-geun/agent-os/releases/latest']);
  expect(githubCalls.every(call=>!call.auth)).toBe(true);
  expect(calls).toEqual([]);
  out=[];
  expect(await run('update','--yes')).toBe(0);
  const text=out.join('\n');
  expect(text).toContain('SHA256SUMS 확인');
  expect(text).toContain('새 DB 마이그레이션 1개 (0002_new.sql)');
  expect(calls.filter(call=>!call.startsWith('tar '))).toEqual(['verify 0.1.0-test.2.staging-'+process.pid,'stop 0.1.0-test.1','start 0.1.0-test.2','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(await lstat(join(home,'releases','0.1.0-test.2','bundle.json')).then(()=>true,()=>false)).toBe(true);
  expect(await readdir(join(home,'private','update-backups'))).toHaveLength(1);
  // The npm registry setting is left alone (a GitHub repository is not an npm registry).
  expect(await readState(home)).toMatchObject({registry:null,latest:{version:'0.1.0-test.2'},last:{outcome:'succeeded',to:'0.1.0-test.2'}});
  // Up to date afterwards.
  out=[];expect(await run('update','--check')).toBe(0);expect(out.join('\n')).toContain('최신입니다');
 });

 it('downloads a pruned GitHub version by its exact tag and verifies its bundle',async()=>{
  const platform=hostPackagePlatform();if(!platform)return;
  await markBundleInstall(versions[0]!);unpublished=true;
  await publishRelease(versions[0]!,platform);
  const run=async(...args:string[])=>packageCommand(['update',...args],{home,root:(await readCurrent(home))!.root,io:io(),fetch:fakeFetch,run:fakeRun,services,readReleaseUse:readUse,env:githubEnv});
  for(const version of [versions[1]!,versions[3]!]){
   await publishRelease(version,platform);
   expect(await run('apply','--version',version,'--yes')).toBe(0);
  }
  expect(await diskVersions()).toEqual([versions[1],versions[3]]);
  githubCalls=[];out=[];
  expect(await run('apply','--version',versions[0]!,'--yes')).toBe(0);
  expect(githubCalls.map(call=>call.url)).toEqual(expect.arrayContaining([
   expect.stringContaining('/releases/tags/v'+versions[0]),expect.stringContaining('/v'+versions[0]+'/SHA256SUMS'),expect.stringContaining('agentos-'+versions[0]+'-'+platform+'.tar.gz')]));
  expect((await readCurrent(home))?.version).toBe(versions[0]);
  expect(out.join('\n')).toContain('SHA256SUMS 확인');
 });

 it('refuses a GitHub bundle whose checksum does not match SHA256SUMS, and changes nothing; no release says how to update',async()=>{
  const platform=hostPackagePlatform();
  if(!platform)return;
  await markBundleInstall('0.1.0-test.1');unpublished=true;
  await publishRelease('0.1.0-test.2',platform,{tamper:true});
  const run=async(...args:string[])=>packageCommand(args,{home,root:await realpath(join(home,'current')),io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...process.env,...githubEnv,AGENTOS_INSTALL_METHOD:'npm',GH_TOKEN:'',GITHUB_TOKEN:''}});
  expect(await run('update','--yes')).toBe(1);
  expect(err.join('\n')).toContain('체크섬이 다릅니다');
  expect(calls).toEqual([]);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  expect(await readdir(join(home,'update','cache')).then(names=>names.filter(name=>name.endsWith('.tar.gz')),()=>[])).toEqual([]);
  github.clear();err=[];
  expect(await run('update','--check')).toBe(1);
  expect(err.join('\n')).toContain('install.sh');
 });

 it('--auto (started by update.auto=apply) defers while an agent run is in progress and changes nothing',async()=>{
  const platform=hostPackagePlatform();
  if(!platform)return;
  await markBundleInstall('0.1.0-test.1');
  const {DatabaseSync}=await import('node:sqlite');
  await rm(join(home,'private','agent-os.db'));
  const db=new DatabaseSync(join(home,'private','agent-os.db'));db.exec("CREATE TABLE native_runs(id text, state text); INSERT INTO native_runs VALUES('r1','running');");db.close();
  const file=await bundleFile('0.1.0-test.2',platform);
  expect(await agentos('update','--bundle',file,'--yes','--auto')).toBe(3);
  expect(out.join('\n')).toContain('자동 적용을 미뤘습니다');
  expect(calls.filter(call=>!call.startsWith('tar ')).filter(call=>!call.startsWith('verify'))).toEqual([]);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
 });

 it('--when-idle (the screen\'s and TUI\'s apply/rollback) never stops the service over a run in progress; once idle it goes ahead',async()=>{
  expect(await agentos('update','--yes')).toBe(0);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  const {DatabaseSync}=await import('node:sqlite');
  await rm(join(home,'private','agent-os.db'));
  const db=new DatabaseSync(join(home,'private','agent-os.db'));db.exec("CREATE TABLE native_runs(id text, state text); INSERT INTO native_runs VALUES('r1','running');");db.close();
  calls=[];out=[];
  expect(await agentos('update','rollback','--yes','--when-idle')).toBe(3);
  expect(out.join('\n')).toContain('되돌리기를 미뤘습니다');
  expect(calls.filter(call=>call.startsWith('stop')||call.startsWith('start'))).toEqual([]);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(await readState(home)).toMatchObject({last:{outcome:'failed',to:'0.1.0-test.1'}});
  calls=[];out=[];
  expect(await agentos('update','apply','--version','0.1.0-test.1','--yes','--when-idle')).toBe(3);
  expect(out.join('\n')).toContain('적용을 미뤘습니다');
  expect(calls.filter(call=>call.startsWith('stop')||call.startsWith('start'))).toEqual([]);
  // The run ended: the same request goes through (verified, stopped, switched, health-checked).
  const done=new DatabaseSync(join(home,'private','agent-os.db'));done.exec("UPDATE native_runs SET state='succeeded'");done.close();
  calls=[];out=[];
  expect(await agentos('update','rollback','--yes','--when-idle')).toBe(0);
  expect(calls).toEqual(['verify 0.1.0-test.1','stop 0.1.0-test.2','start 0.1.0-test.1','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
 });

 it('a rollback the database does not allow (a migration that is not additive) is refused before anything stops; --force is the terminal owner\'s, with the snapshot',async()=>{
  await agentos('update','--yes');
  // The running release brought a migration test.1 does not know, and the database has it.
  const migrations=join(releaseRoot(home,'0.1.0-test.2',PACKAGE_NAME),'packages','db','migrations');await mkdir(migrations,{recursive:true});
  await writeFile(join(migrations,'0002_drop.sql'),'ALTER TABLE a DROP COLUMN x;\n');
  const {DatabaseSync}=await import('node:sqlite');
  await rm(join(home,'private','agent-os.db'));
  const db=new DatabaseSync(join(home,'private','agent-os.db'));db.exec("CREATE TABLE aos_migrations(name text); INSERT INTO aos_migrations VALUES('0002_drop.sql');");db.close();
  const before=await readFile(join(home,'private','agent-os.db'));
  for(const args of [['rollback','--yes'],['--rollback','--yes'],['apply','--version','0.1.0-test.1','--yes']]){
   calls=[];err=[];
   expect(await agentos('update',...args),args.join(' ')).toBe(1);
   expect(err.join('\n')).toMatch(/0002_drop\.sql/);expect(err.join('\n')).toContain('DB 마이그레이션은 되돌리지 않습니다');
   expect(calls.filter(call=>/^(stop|start)/.test(call))).toEqual([]);
   expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  }
  expect(await readFile(join(home,'private','agent-os.db'))).toEqual(before);
  calls=[];
  expect(await agentos('update','rollback','--yes','--force')).toBe(0);
  expect(calls).toEqual(['verify 0.1.0-test.1','stop 0.1.0-test.2','start 0.1.0-test.1','health ok']);
  // Never a down-migration: the old release got the database exactly as it was, and a snapshot is kept.
  expect(await readFile(join(home,'private','agent-os.db'))).toEqual(before);
  expect(await readdir(join(home,'private','update-backups'))).not.toEqual([]);
 });

 it('a rollback whose old release does not come up returns to the running one; a version the owner took back is not offered automatically again',async()=>{
  await agentos('update','--yes');
  healthyVersions.delete('0.1.0-test.1');calls=[];
  expect(await agentos('update','rollback','--yes','--health-timeout','1')).toBe(1);
  expect(calls).toEqual(['verify 0.1.0-test.1','stop 0.1.0-test.2','start 0.1.0-test.1','health fail','stop 0.1.0-test.1','start 0.1.0-test.2','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  healthyVersions.add('0.1.0-test.1');
  expect(await agentos('update','apply','--version','0.1.0-test.1','--yes')).toBe(0);
  calls=[];out=[];
  expect(await agentos('update','--yes')).toBe(0);
  expect(out.join('\n')).toContain('자동으로는 다시 시도하지 않습니다');expect(calls).toEqual([]);
 });

 it('update list tells the kept releases and what can be installed; a version that is not kept is refused for rollback',async()=>{
  await agentos('update','--yes');out=[];
  expect(await agentos('update','list','--json')).toBe(0);
  const list=JSON.parse(out.join('\n')) as {current:string;rollbackTarget:string;kept:{version:string}[];available:{items:{version:string}[]}};
  expect(list).toMatchObject({current:'0.1.0-test.2',rollbackTarget:'0.1.0-test.1'});
  expect(list.kept.map(item=>item.version).sort()).toEqual(['0.1.0-test.1','0.1.0-test.2']);
  await writeUpdateSettings(home,{channel:'beta'});out=[];expect(await agentos('update','list')).toBe(0);
  expect(out.join('\n')).toMatch(/0\.1\.0-test\.4.*다운로드 필요/);expect(out.join('\n')).toMatch(/0\.1\.0-test\.1.*로컬 보관/);
  expect(await agentos('update','rollback','--version','0.1.0-test.4','--yes')).toBe(1);
  expect(err.join('\n')).toContain('보관된 릴리스가 아닙니다');
 });

 it('services another install runs (a source checkout) are not ours: the default ServiceControl does not count them as running',async()=>{
  const {defaultServices}=await import('../../scripts/agentos-cli/update.ts');
  const record=(entry:string)=>writeFile(join(home,'private','control-process.json'),JSON.stringify({pid:1,entry}),{mode:0o600});
  await record('/Users/x/code/agent-os/apps/control/src/main.ts');
  expect(await defaultServices(home).running()).toBe(false);
  await record(join(home,'current','apps','control','src','main.ts'));
  expect(await defaultServices(home).running()).toBe(true);
  await record(join(await realpath(join(home,'releases')),'0.1.0-test.1','lib','x','apps','control','src','main.ts'));
  expect(await defaultServices(home).running()).toBe(true);
 });

 it('refuses on a source checkout',async()=>{
  const checkout=join(base,'checkout');await mkdir(checkout,{recursive:true});
  const code=await packageCommand(['update','--check'],{home,root:checkout,io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...process.env,AGENTOS_INSTALL_METHOD:'source'}});
  expect(code).toBe(1);
  expect(err.join('\n')).toContain('migrate-to-package');
 });
 // ---- zero-downtime path (docs/zero-downtime-update.md) ----
 /** The release `version` gains generation support and `migration` (re-manifested), the home a supervisor in generation mode and a busy run. */
 async function zeroDowntimeHome(version:string,migration:string|null){
  await mkdir(join(fixtures,version,'apps','control','src'),{recursive:true});await writeFile(join(fixtures,version,'apps','control','src','control-generation.ts'),'// generation mode\n');
  if(migration){await mkdir(join(fixtures,version,'packages','db','migrations'),{recursive:true});await writeFile(join(fixtures,version,'packages','db','migrations','0099_zero.sql'),migration);}
  await fixturePackage(join(fixtures,version),version);
  await writeFile(join(home,'private','supervisor-state.json'),JSON.stringify({pid:1,started:'x',paused:false,generations:1}),{mode:0o600});
  await writeFile(join(home,'private','generations.json'),JSON.stringify({format:1,active:{id:'g-old-00000001',version:'0.1.0-test.1',root:join(home,'current'),port:4311,pid:1},draining:[],updatedAt:new Date().toISOString()}),{mode:0o600});
  const {DatabaseSync}=await import('node:sqlite');
  await rm(join(home,'private','agent-os.db'));
  const db=new DatabaseSync(join(home,'private','agent-os.db'));db.exec("CREATE TABLE native_runs(id text, state text); INSERT INTO native_runs VALUES('r1','running');");db.close();
 }
 const switches:string[]=[];
 const zeroDowntime=async(reply:Partial<import('../../scripts/control-generations.ts').SwitchReply>,...args:string[])=>{
  const root=await realpath(join(home,'current'));
  return packageCommand(args,{home,root,io:io(),fetch:fakeFetch,run:fakeRun,services,
   generations:{switch:async request=>{switches.push(request.version+' '+versionOf(request.root));return {id:request.id,outcome:'promoted',reason:null,active:'g-new',draining:'g-old-00000001',ownedByDraining:1,...reply};}},
   env:{...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm',AGENTOS_GENERATION_MIN_FREE_MB:'0'}});
 };

 it('zero-downtime: update.auto=apply no longer waits for a busy agent — the new release takes new requests, the old one finishes its run',async()=>{
  await zeroDowntimeHome('0.1.0-test.2','-- aos:compat expand\nCREATE TABLE zero_downtime_test(id text);\n');switches.length=0;
  expect(await zeroDowntime({},'update','--yes','--auto')).toBe(0);
  expect(switches).toEqual(['0.1.0-test.2 0.1.0-test.2']);
  // Nothing was stopped or started: the supervisor switched generations.
  expect(calls.filter(call=>call.startsWith('stop')||call.startsWith('start'))).toEqual([]);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
  expect(out.join('\n')).toContain('무중단 업데이트 완료');
  expect(out.join('\n')).toContain('1개는 0.1.0-test.1에서 끝까지');
  expect(await readState(home)).toMatchObject({current:'0.1.0-test.2',previous:'0.1.0-test.1',last:{outcome:'succeeded'}});
  // The draining release is kept.
  expect(await lstat(releaseRoot(home,'0.1.0-test.1',PACKAGE_NAME)).then(()=>true,()=>false)).toBe(true);
 });

 it('zero-downtime: a destructive migration falls back to the old path with the reason (busy + --auto: deferred, release prepared)',async()=>{
  await zeroDowntimeHome('0.1.0-test.2','-- aos:compat expand\nALTER TABLE native_runs DROP COLUMN model;\n');switches.length=0;
  expect(await zeroDowntime({},'update','--yes','--auto')).toBe(3);
  expect(switches).toEqual([]);
  expect(out.join('\n')).toContain('이전 코드와 함께 쓸 수 없는 DB 마이그레이션: 0099_zero.sql');
  expect(out.join('\n')).toContain('자동 적용을 미뤘습니다');
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  expect(calls.filter(call=>call.startsWith('stop')||call.startsWith('start'))).toEqual([]);
  // An explicit update takes the old path (stop → switch → start) and says why.
  out=[];calls=[];
  expect(await zeroDowntime({},'update','--yes')).toBe(0);
  expect(out.join('\n')).toContain('무중단 경로를 쓸 수 없어 기존 방식');
  expect(calls).toContain('stop 0.1.0-test.1');expect(calls).toContain('start 0.1.0-test.2');
 });

 it('zero-downtime: a new generation that fails its health check changes nothing (the old one keeps running) and counts as rolled back',async()=>{
  await zeroDowntimeHome('0.1.0-test.2',null);switches.length=0;
  expect(await zeroDowntime({outcome:'rolled_back',reason:'헬스 확인 시간 초과'},'update','--yes')).toBe(1);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  expect(calls.filter(call=>call.startsWith('stop')||call.startsWith('start'))).toEqual([]);
  expect(err.join('\n')).toContain('끊김 없이 계속 동작');
  expect(await readState(home)).toMatchObject({rolledBack:{'0.1.0-test.2':1},last:{outcome:'rolled_back'}});
  // status shows whether the zero-downtime path is available.
  out=[];
  expect(await zeroDowntime({},'update','status')).toBe(0);
  expect(out.join('\n')).toContain('무중단 업데이트: 가능');
 });

 // ---- <home>/update/progress.json: what the update screen shows, whoever started the update ----
 const stageList=async()=>(await readProgressFile(home))?.stages.map(stage=>stage.name+':'+stage.state)??null;
 /** The fake services, telling which stage was on record when each was asked. */
 const watched=(seen:string[]):ServiceControl=>{
  const note=async(what:string)=>{const file=await readProgressFile(home);seen.push(what+' '+(file?.stages.findLast(stage=>stage.state==='active')?.name??'-')+' '+file?.state);};
  return {running:()=>services.running(),stop:async root=>{await note('stop');await services.stop(root);},start:async root=>{await note('start');await services.start(root);},healthy:async ms=>{await note('health');return services.healthy(ms);}};
 };
 const env=()=>({...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm'});
 const watchedUpdate=async(seen:string[],...args:string[])=>packageCommand(args,{home,root:await realpath(join(home,'current')),io:io(),fetch:fakeFetch,run:fakeRun,services:watched(seen),env:env()});

 it('progress: every stage of the stop-and-restart way is on record while it runs, then the result; a check leaves none',async()=>{
  const seen:string[]=[];
  expect(await agentos('update','--check')).toBe(0);
  expect(await readProgressFile(home)).toBeNull();
  expect(await watchedUpdate(seen,'update','--yes')).toBe(0);
  expect(seen).toEqual(['stop restart running','start start running','health health running']);
  const file=(await readProgressFile(home))!;
  expect(file).toMatchObject({kind:'apply',trigger:'terminal',from:'0.1.0-test.1',to:'0.1.0-test.2',mode:'restart',state:'succeeded',restarted:true,reason:null});
  expect(await stageList()).toEqual(['check:done','download:skipped','verify:done','install:done','self_check:done','restart:done','start:done','health:done']);
  expect(file.stages.filter(stage=>stage.state==='done').every(stage=>stage.startedAt&&stage.endedAt&&stage.endedAt>=stage.startedAt)).toBe(true);
  // The same names in the terminal; and nothing on record of a run that had nothing to do.
  expect(out).toContain('▸ 새 버전 자체 검사');
  expect(await agentos('update','--yes')).toBe(0);
  expect(await readProgressFile(home)).toBeNull();
 });

 it('a person at a terminal reads a few lines; the steps show with --verbose and when it fails (owner, 2026-12-26)',async()=>{
  const at=async(answer:string,...args:string[])=>{out=[];err=[];return await packageCommand(args,{home,root:await realpath(join(home,'current')),io:{...io(),tty:true,ask:async question=>{out.push(question);return answer;}},fetch:fakeFetch,run:fakeRun,services,env:env()});};
  expect(await at('n','update')).toBe(1);
  expect(out).toEqual(['현재 버전 0.1.0-test.1 · 새 버전 0.1.0-test.2','업데이트할까요? 서비스가 잠시 멈췄다가 다시 시작됩니다. [y/N] ','적용하지 않았습니다.']);expect(err).toEqual([]);
  expect(await at('y','update')).toBe(0);
  expect(out.length).toBeLessThanOrEqual(5);
  expect(out[0]).toBe('현재 버전 0.1.0-test.1 · 새 버전 0.1.0-test.2');
  expect(out.at(-1)).toBe('✓ 업데이트 완료: 0.1.0-test.1 → 0.1.0-test.2 (되돌리기: agentos update rollback)');
  expect(out.join('\n')).not.toMatch(/▸|manifest|package verify/);expect(err).toEqual([]);
  expect(await at('y','update')).toBe(0);expect(out).toEqual(['✓ 최신 버전입니다 (0.1.0-test.2)']);
  expect(await at('y','update','rollback','--verbose')).toBe(0);expect(out).toContain('▸ 새 버전 자체 검사');
  tags.latest='0.1.0-test.3';
  expect(await at('y','update','apply','--version','0.1.0-test.3','--health-timeout','1')).toBe(1);
  expect(err.join('\n')).toContain('진행 과정:');expect(err.join('\n')).toContain('▸ 새 버전 자체 검사');
 },30_000);

 it('progress: a release that does not come up is on record as taken back, with the reason; the screen as who started it',async()=>{
  tags.latest='0.1.0-test.3';const seen:string[]=[];
  expect(await watchedUpdate(seen,'update','apply','--version','0.1.0-test.3','--yes','--when-idle','--health-timeout','1')).toBe(1);
  expect(seen).toEqual(['stop restart running','start start running','health health running','stop rollback running','start rollback running','health rollback running']);
  const file=(await readProgressFile(home))!;
  expect(file).toMatchObject({trigger:'screen',state:'rolled_back',to:'0.1.0-test.3'});
  expect(file.reason).toMatch(/헬스 확인 실패: 503 — 이전 버전 정상 동작/);
  expect((await stageList())!.slice(-3)).toEqual(['start:done','health:failed','rollback:done']);
  expect((await updateProgressView(home,{running:'0.1.0-test.1'})).update).toMatchObject({state:'rolled_back',from:'0.1.0-test.1',to:'0.1.0-test.3'});
 });

 it('progress: a download refused by its integrity ends as failed at the check, without the path of this machine',async()=>{
  tampered.add('0.1.0-test.2');
  const code=await watchedUpdate([],'update','--yes');
  expect(code).toBe(1);
  const view=await updateProgressView(home,{running:'0.1.0-test.1'});
  expect(view.update).toMatchObject({state:'failed'});expect(view.update!.reason).toMatch(/검증 실패/);expect(view.blocked).toBeNull();
  expect(JSON.stringify(view)).not.toContain(home);
 });

 it('progress: an automatic update goes on with the record Control began for the download; a deferred one says why',async()=>{
  await zeroDowntimeHome('0.1.0-test.2','ALTER TABLE native_runs DROP COLUMN model;\n');
  const begun=await UpdateProgressRecorder.begin(home,{kind:'apply',trigger:'automatic',from:'0.1.0-test.1',to:'0.1.0-test.2'});
  begun.stage('check');begun.stage('download');begun.download(120,120);begun.stage('verify');await begun.handOver();
  const tarball=join(base,'t.tgz');await writeFile(tarball,tarballBytes('0.1.0-test.2'));
  const run:CommandRunner=async(program,args,options)=>program==='tar'?{code:0,stdout:JSON.stringify({name:PACKAGE_NAME,version:'0.1.0-test.2'}),stderr:''}:fakeRun(program,args,options);
  expect(await packageCommand(['update','--tarball',tarball,'--yes','--auto'],{home,root:await realpath(join(home,'current')),io:io(),fetch:fakeFetch,run,services,env:{...env(),AGENTOS_GENERATION_MIN_FREE_MB:'0',[progressIdVariable]:begun.id}})).toBe(3);
  const file=(await readProgressFile(home))!;
  expect(file).toMatchObject({id:begun.id,trigger:'automatic',state:'deferred',download:{received:120,total:120},startedAt:begun.file.startedAt});
  expect(file.reason).toContain('미뤘습니다');
  expect((await stageList())!.slice(0,5)).toEqual(['check:done','download:done','verify:done','install:done','self_check:done']);
 });

 it('progress: the zero-downtime way follows the new generation in the database — start, health, switch — and leaves the old one finishing',async()=>{
  await zeroDowntimeHome('0.1.0-test.2','-- aos:compat expand\nCREATE TABLE zero_downtime_test(id text);\n');
  const old:GenerationLine={id:'g-old-00000001',version:'0.1.0-test.1',state:'active',port:4311,runs:1,alive:true,since:null};
  let lines=[old];const seen:string[]=[];
  const active=async()=>(await readProgressFile(home))?.stages.findLast(stage=>stage.state==='active')?.name;
  const until=async(name:string)=>{for(let n=0;n<100&&await active()!==name;n++)await new Promise(done=>setTimeout(done,50));seen.push(await active()??'-');};
  expect(await packageCommand(['update','--yes'],{home,root:await realpath(join(home,'current')),io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...env(),AGENTOS_GENERATION_MIN_FREE_MB:'0'},generationLines:async()=>lines,
   generations:{switch:async request=>{
    await until('start');
    lines=[old,{...old,id:'g-new',version:'0.1.0-test.2',state:'standby',runs:0}];await until('health');
    lines=[{...old,state:'draining'},{...old,id:'g-new',version:'0.1.0-test.2',state:'active',runs:0}];await until('switch');
    return {id:request.id,outcome:'promoted',reason:null,active:'g-new',draining:old.id,ownedByDraining:1};
   }}})).toBe(0);
  expect(seen).toEqual(['start','health','switch']);
  expect(await readProgressFile(home)).toMatchObject({mode:'zero_downtime',state:'succeeded'});
  expect((await stageList())!.slice(5)).toEqual(['start:done','health:done','switch:done','drain:active']);
 });

 it('progress: a new generation that is not ready ends as taken back; the supervisor refusing the switch starts the other way anew',async()=>{
  await zeroDowntimeHome('0.1.0-test.2',null);
  expect(await zeroDowntime({outcome:'rolled_back',reason:'헬스 확인 시간 초과 (180초)',draining:null},'update','--yes')).toBe(1);
  expect(await readProgressFile(home)).toMatchObject({state:'rolled_back',mode:'zero_downtime'});
  expect((await readProgressFile(home))!.reason).toContain('헬스 확인 시간 초과');
  expect((await stageList())!.slice(5)).toEqual(['start:failed','health:pending','switch:pending','drain:pending']);
  expect(await zeroDowntime({outcome:'refused',reason:'활성 세대가 없음',draining:null},'update','--yes')).toBe(0);
  expect(await readProgressFile(home)).toMatchObject({state:'succeeded',mode:'restart'});
  expect((await stageList())!.slice(5)).toEqual(['restart:done','start:done','health:done']);
 });

 it('progress: status tells a running update; a record that cannot be written does not stop the update',async()=>{
  const recorder=await UpdateProgressRecorder.begin(home,{kind:'apply',trigger:'terminal',from:'0.1.0-test.1',to:'0.1.0-test.2'});
  recorder.stage('download');recorder.download(52_428_800,104_857_600);await recorder.handOver();
  expect(await agentos('update','status')).toBe(0);
  expect(out.join('\n')).toMatch(/진행 중: 0\.1\.0-test\.1 → 0\.1\.0-test\.2 업데이트 · 다운로드 50% \(50 \/ 100 MB\)/);
  await rm(join(home,'update','progress.json'));await mkdir(join(home,'update','progress.json','x'),{recursive:true});
  expect(await agentos('update','--yes')).toBe(0);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.2');
 });
});

describe('registry helpers',()=>{
 it('orders npm versions with prereleases',()=>{
  expect(compareSemver('0.1.0-test.2','0.1.0-test.10')).toBeLessThan(0);
  expect(compareSemver('0.1.0','0.1.0-test.9')).toBeGreaterThan(0);
  expect(compareSemver('1.0.0+local.1','1.0.0')).toBe(0);
  expect(compareSemver('1.2.3-beta','1.2.3-alpha.5')).toBeGreaterThan(0);
  expect(compareSemver('2.0.0','10.0.0')).toBeLessThan(0);
 });
 it('checks integrity and shasum',()=>{
  const bytes=Buffer.from('x');
  expect(verifyIntegrity(bytes,{integrity:sha512(bytes)})).toMatchObject({ok:true});
  expect(verifyIntegrity(bytes,{shasum:createHash('sha1').update(bytes).digest('hex')})).toMatchObject({ok:true});
  expect(verifyIntegrity(bytes,{integrity:sha512('y')})).toMatchObject({ok:false});
  expect(verifyIntegrity(bytes,{})).toMatchObject({ok:false});
 });
});

describe('migrate-to-package --dry-run',()=>{
 let base:string;
 beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-migrate-'));});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 it('shows the code, service and command changes and keeps data; changes nothing',async()=>{
  const home=join(base,'home'),checkout=join(base,'code','agent-os'),user=join(base,'user');
  await mkdir(join(home,'private'),{recursive:true});await mkdir(checkout,{recursive:true});
  await writeFile(join(home,'private','control-process.json'),JSON.stringify({pid:1,entry:join(checkout,'apps/control/src/main.ts')}));
  const definition=process.platform==='darwin'?join(user,'Library','LaunchAgents','ai.agent-os.control.plist'):join(user,'.config','systemd','user','agentos.service');
  await mkdir(join(definition,'..'),{recursive:true});
  await writeFile(definition,'<string>'+join(checkout,'scripts/agent-os.ts')+'</string><string>--home</string><string>'+home+'</string>');
  const before=JSON.stringify(await Promise.all([readdir(home,{recursive:true}),readFile(definition,'utf8')]));
  const plan=await migrationPlan({home,root:checkout,io:{out:()=>{},err:()=>{},tty:false},env:{HOME:user,PATH:process.env.PATH,AGENTOS_INSTALL_METHOD:'source'}},{version:'1.0.0',offline:true});
  expect(plan).toMatchObject({dryRun:true,from:{installMethod:'source',root:checkout},to:{version:'1.0.0',release:releaseRoot(home,'1.0.0',PACKAGE_NAME),current:join(home,'current')},
   service:{definition,forThisHome:true,program:join(checkout,'scripts/agent-os.ts'),after:join(home,'current','scripts','agent-os.ts')}});
  expect(plan.processes).toEqual([{name:'control',entry:join(checkout,'apps/control/src/main.ts'),fromThisCheckout:true}]);
  expect(plan.warnings.join(' ')).toContain('agentos down');
  expect(plan.rollback.join(' ')).toContain(checkout);
  expect(JSON.stringify(await Promise.all([readdir(home,{recursive:true}),readFile(definition,'utf8')]))).toBe(before);
  // Without --dry-run the command refuses.
  const errors:string[]=[];
  expect(await packageCommand(['migrate-to-package'],{home,root:checkout,io:{out:()=>{},err:text=>errors.push(text),tty:false}})).toBe(2);
  expect(errors.join('')).toContain('--dry-run');
 });
});

describe('Control: daily check, settings, agentos_upgrade on an npm install',()=>{
 let base:string;
 beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-watch-'));});
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});
 const memoryStore=()=>{const values=new Map<string,string>();return {get:async(name:string)=>values.get(name),set:async(name:string,value:string)=>{values.set(name,value);}};};

 it('settings rows validate update.channel and update.auto (default stable / check)',async()=>{
  const store=memoryStore(),rows=packageUpdateSettingRows(store);
  const channel=rows.find(row=>row.key==='update.channel')!,auto=rows.find(row=>row.key==='update.auto')!;
  expect(await channel.read()).toBe('stable');expect(await auto.read()).toBe('check');
  expect(()=>channel.parse('nightly')).toThrow(AppError);
  await channel.write(channel.parse('BETA'));await auto.write(auto.parse('download'));
  expect(JSON.parse((await store.get('package-update-settings.json'))!)).toEqual({channel:'beta',auto:'download'});
  // apply: fetch, verify and apply with agentos update (update.auto=apply); anything else is refused.
  expect(auto.parse('Apply')).toBe('apply');
  expect(()=>auto.parse('always')).toThrow(AppError);
 });

 it('checks the registry, records the result, downloads with auto=download, and stays idle on a checkout',async()=>{
  const home=join(base,'home'),root=join(base,'pkg');await fixturePackage(root,'1.0.0');
  const bytes=Buffer.from('tarball 1.1.0');
  const fetcher:FetchLike=async url=>url.endsWith('.tgz')?{ok:true,status:200,json:async()=>({}),arrayBuffer:async()=>bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.length) as ArrayBuffer}:
   {ok:true,status:200,json:async()=>({name:PACKAGE_NAME,'dist-tags':{latest:'1.1.0'},versions:{'1.1.0':{version:'1.1.0',dist:{tarball:'https://r.test/a-1.1.0.tgz',integrity:sha512(bytes)}}}}),arrayBuffer:async()=>new ArrayBuffer(0)};
  const store=memoryStore();
  const watcher=new PackageUpdateWatcher({home,root,store,fetch:fetcher,installMethod:'npm',env:{AGENTOS_NPM_REGISTRY:'https://r.test/'}});
  expect(await watcher.checkNow()).toMatchObject({current:'1.0.0',latest:'1.1.0',available:true,downloaded:null,error:null});
  expect(JSON.parse(await readFile(join(home,'update','check.json'),'utf8'))).toMatchObject({latest:'1.1.0',available:true});
  await store.set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'download'}));
  expect(await watcher.checkNow()).toMatchObject({downloaded:'1.1.0'});
  expect(await readState(home)).toMatchObject({downloaded:{version:'1.1.0'}});
  await store.set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'off'}));
  expect(await watcher.check()).toMatchObject({latest:null,available:false});
  const idle=new PackageUpdateWatcher({home,root,store,fetch:fetcher,installMethod:'source'});
  expect(idle.applies).toBe(false);
 });

 it('on a release-bundle install the daily check reads GitHub releases; auto=apply starts agentos update --bundle once, auto=check only reports',async()=>{
  const home=join(base,'home'),root=join(base,'pkg');await fixturePackage(root,'1.0.0');
  const platform=hostPackagePlatform()??'darwin-arm64';
  await mkdir(join(home,'releases','1.0.0'),{recursive:true});await writeFile(join(home,'releases','1.0.0','bundle.json'),'{}');
  const name='agentos-1.1.0-'+platform+'.tar.gz',bytes=Buffer.from('bundle 1.1.0'),urls:string[]=[];
  const answer=(value:Buffer|object)=>{const data=Buffer.isBuffer(value)?value:Buffer.from(JSON.stringify(value));return {ok:true,status:200,json:async()=>JSON.parse(data.toString()),arrayBuffer:async()=>data.buffer.slice(data.byteOffset,data.byteOffset+data.length) as ArrayBuffer};};
  const fetcher:FetchLike=async url=>{
   urls.push(url);
   if(url==='https://api.github.test/repos/o/r/releases/latest')return answer({tag_name:'v1.1.0',assets:[{name,url:'a1',browser_download_url:'https://dl.test/'+name},{name:'SHA256SUMS',url:'a2',browser_download_url:'https://dl.test/SHA256SUMS'}]});
   if(url==='https://dl.test/'+name)return answer(bytes);
   if(url==='https://dl.test/SHA256SUMS')return answer(Buffer.from(sha256(bytes)+'  '+name+'\n'));
   return {ok:false,status:404,json:async()=>({}),arrayBuffer:async()=>new ArrayBuffer(0)};
  };
  const store=memoryStore(),applied:unknown[]=[];
  const watcher=new PackageUpdateWatcher({home,root,store,fetch:fetcher,installMethod:'npm',env:{AGENTOS_GITHUB_API:'https://api.github.test',AGENTOS_RELEASE_REPO:'o/r'},apply:async input=>{applied.push(input);}});
  expect(await watcher.checkNow()).toMatchObject({source:'github',distTag:'github:o/r',current:'1.0.0',latest:'1.1.0',available:true,downloaded:null,applying:null,error:null});
  expect(urls.some(url=>url.includes('registry')||url.includes('npmjs'))).toBe(false);
  expect(applied).toEqual([]);
  await store.set('package-update-settings.json',JSON.stringify({channel:'stable',auto:'apply'}));
  expect(await watcher.checkNow()).toMatchObject({downloaded:'1.1.0',applying:'1.1.0'});
  const record=(await readProgressFile(home))!;
  expect(applied).toEqual([{home,version:'1.1.0',file:join(home,'update','cache',name),kind:'bundle',progressId:record.id}]);
  // The download Control did is on record as part of the automatic update, for the updater to go on with.
  expect(record).toMatchObject({trigger:'automatic',from:'1.0.0',to:'1.1.0',state:'running'});
  expect(record.stages.map(stage=>stage.name+':'+stage.state)).toEqual(['check:done','download:skipped','verify:active','install:pending','self_check:pending']);
  expect(await readFile(join(home,'update','cache',name),'utf8')).toBe('bundle 1.1.0');
  // Once per version per run of Control; the agent's tool (apply:false) never starts one.
  expect(await watcher.checkNow()).toMatchObject({applying:null});
  expect(applied).toHaveLength(1);
  const fresh=new PackageUpdateWatcher({home,root,store,fetch:fetcher,installMethod:'npm',env:{AGENTOS_GITHUB_API:'https://api.github.test',AGENTOS_RELEASE_REPO:'o/r'},apply:async input=>{applied.push(input);}});
  expect(await fresh.checkNow({apply:false})).toMatchObject({downloaded:'1.1.0',applying:null});
  expect(applied).toHaveLength(1);
 });

 it('agentos_upgrade refuses proposals and approvals on an npm install, with the agentos update hint',async()=>{
  const live=join(base,'live'),privateDir=join(base,'private'),workspace=join(base,'workspace');
  await mkdir(join(live,'apps/control/src'),{recursive:true});await writeFile(join(live,'apps/control/src/a.ts'),'export const a=1;\n');await writeFile(join(live,'package.json'),'{"name":"x","version":"1.0.0"}');await writeFile(join(live,'tsconfig.json'),'{}');
  await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  const service=new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,edition:'macos',installMethod:'npm',spawnRunner:()=>{throw new Error('must not run');}});
  const error=await service.agentAction({action:'propose',summary:'x'}).then(()=>null,(caught:unknown)=>caught);
  expect(error).toBeInstanceOf(AppError);
  expect(error).toMatchObject({code:'package_install_update',status:409,message:expect.stringContaining('agentos update')});
  expect((await service.status()).edition).toMatchObject({installMethod:'npm',hint:expect.stringContaining('agentos update')});
 });

});
