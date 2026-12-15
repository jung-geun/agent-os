import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cp,lstat,mkdir,mkdtemp,readdir,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME,hostPackagePlatform,type PackageManifest} from '@agent-os/contracts/npm-package';
import {hashTree} from '../../scripts/build-npm-package.ts';
import {packageCommand,type CommandRunner,type ServiceControl} from '../../scripts/agentos-cli/update.ts';
import {readCurrent,readState,releaseRoot} from '../../scripts/agentos-cli/package-release.ts';
import {migrationPlan} from '../../scripts/agentos-cli/package-migrate.ts';
import {compareSemver,verifyIntegrity,type FetchLike} from '../../apps/control/src/package-registry.ts';
import {PackageUpdateWatcher,packageUpdateSettingRows} from '../../apps/control/src/package-update.ts';
import {UpgradeService} from '../../apps/control/src/upgrade.ts';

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

describe('agentos update',()=>{
 let base:string,home:string,fixtures:string,out:string[],err:string[],calls:string[],tags:Record<string,string>,healthyVersions:Set<string>,running:boolean,tampered:Set<string>,unpublished:boolean;
 const versions=['0.1.0-test.1','0.1.0-test.2','0.1.0-test.3','0.1.0-test.4'];
 const tarballBytes=(version:string)=>Buffer.from('tarball of '+version);
 const fakeFetch:FetchLike=async url=>{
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
 const agentos=async(...args:string[])=>{const root=await realpath(join(home,'current'));return packageCommand(args,{home,root,io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...process.env,AGENTOS_NPM_REGISTRY:'https://registry.test/',AGENTOS_INSTALL_METHOD:'npm'}});};

 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-update-'));home=join(base,'home');fixtures=join(base,'fixtures');
  out=[];err=[];calls=[];tags={latest:'0.1.0-test.2',beta:'0.1.0-test.4'};healthyVersions=new Set(['0.1.0-test.1','0.1.0-test.2','0.1.0-test.4']);running=true;tampered=new Set();unpublished=false;
  for(const version of versions)await fixturePackage(join(fixtures,version),version);
  // Installed: test.1 as <home>/current, with a database.
  await cp(join(fixtures,'0.1.0-test.1'),releaseRoot(home,'0.1.0-test.1',PACKAGE_NAME),{recursive:true});
  await symlink(join('releases','0.1.0-test.1','lib','node_modules',...PACKAGE_NAME.split('/')),join(home,'current'));
  await mkdir(join(home,'private'),{recursive:true,mode:0o700});await writeFile(join(home,'private','agent-os.db'),'data of test.1',{mode:0o600});
 });
 afterEach(async()=>{await rm(base,{recursive:true,force:true});});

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
  expect(calls).toEqual(['stop 0.1.0-test.2','start 0.1.0-test.1','health ok']);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.1');
  out=[];
  expect(await agentos('update','status','--json')).toBe(0);
  const status=JSON.parse(out.join('\n')) as Record<string,unknown>;
  expect(status).toMatchObject({installMethod:'npm',current:{version:'0.1.0-test.1'},previous:'0.1.0-test.2',channel:'stable',distTag:'latest',auto:'check',releases:expect.arrayContaining(['0.1.0-test.1','0.1.0-test.2'])});
 });

 it('switches channels (saved for next time), follows the beta dist-tag, and keeps the newest three releases',async()=>{
  expect(await agentos('update','--channel','beta','--yes')).toBe(0);
  expect((await readCurrent(home))!.version).toBe('0.1.0-test.4');
  expect(JSON.parse(await readFile(join(home,'private','package-update-settings.json'),'utf8'))).toMatchObject({channel:'beta'});
  await agentos('update','--version','0.1.0-test.2','--yes');
  await agentos('update','--version','0.1.0-test.1','--yes');
  await agentos('update','--version','0.1.0-test.3','--yes','--health-timeout','1');// fails, rolled back: kept as an installed release only by recency
  const releases=(await readdir(join(home,'releases'))).filter(name=>!name.includes('staging'));
  expect(releases.length).toBeLessThanOrEqual(3);
  expect(releases).toContain('0.1.0-test.1');
  expect(releases).toContain('0.1.0-test.2');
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

 it('refuses on a source checkout',async()=>{
  const checkout=join(base,'checkout');await mkdir(checkout,{recursive:true});
  const code=await packageCommand(['update','--check'],{home,root:checkout,io:io(),fetch:fakeFetch,run:fakeRun,services,env:{...process.env,AGENTOS_INSTALL_METHOD:'source'}});
  expect(code).toBe(1);
  expect(err.join('\n')).toContain('migrate-to-package');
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
  expect(()=>auto.parse('apply')).toThrow(AppError);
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
