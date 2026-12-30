import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {chmod,cp,lstat,mkdir,mkdtemp,readFile,readlink,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {PACKAGE_NAME,PackageManifest,nativeBinaries,platformPackageName} from '@agent-os/contracts/npm-package';
import {baseVersion,buildNpmPackage,collectSourceFiles,generatePackageJson,lockfileVersions,peerGroups,repoRoot,secretLike,type BuildResult} from '../../scripts/build-npm-package.ts';
import {linkWorkspace,materializeNatives,verifyManifest} from '../../scripts/agentos-cli/package-release.ts';
import {entryNodeFlags,logicalInstallRoot} from '../../scripts/install-root.ts';
import {detectInstallMethod} from '../../apps/control/src/edition.ts';

/*
 * The npm package build (scripts/build-npm-package.ts, docs/release.md): what goes in (no tests, docs sources or secrets), the
 * generated package.json (exact lockfile versions, no install scripts), manifest.json and its verification, platform packages
 * with the native helpers, the installer's workspace links, the install root named through <home>/current, and install-method
 * detection.
 */

describe('package contents',()=>{
 let files:string[];
 beforeAll(async()=>{files=await collectSourceFiles();},60_000);

 it('ships the runtime sources and leaves out tests, docs, dev scripts, native sources and secrets',()=>{
  for(const needed of ['apps/control/src/main.ts','scripts/agentos.ts','scripts/agent-os.ts','scripts/services.ts','scripts/install-root.ts','scripts/agentos-cli/update.ts','packages/contracts/src/index.ts','packages/db/migrations','infra/compose.yaml'])
   expect(files.some(file=>file===needed||file.startsWith(needed+'/')),needed).toBe(true);
  expect(files.filter(file=>file.startsWith('tests/')||file.startsWith('docs/'))).toEqual([]);
  expect(files.filter(file=>/\.test\.(ts|tsx)$/.test(file))).toEqual([]);
  expect(files.filter(file=>file.startsWith('apps/web/src/')||file.startsWith('apps/desktop-mac/'))).toEqual([]);
  expect(files.filter(file=>/^scripts\/(build-|images-smoke|linux-test|install-linux|npm-package\/)/.test(file))).toEqual([]);
  expect(files.filter(file=>/^infra\/(host-tools|native-exec-sandbox|os|vz|agentos-go|disk-scan)\//.test(file)||file==='scripts/disk-scan-bench.ts')).toEqual([]);
  expect(files.filter(secretLike)).toEqual([]);
  expect(files.filter(file=>/\.(orig|rej|swp)$/.test(file)||file.split('/').some(part=>part.startsWith('.')))).toEqual([]);
 });

 it('recognises secret-looking files',()=>{
  for(const path of ['a/.env','a/.env.local','x/server.pem','x/id_ed25519','x/.npmrc','x/secrets.json','x/key.p12'])expect(secretLike(path),path).toBe(true);
  for(const path of ['apps/control/src/secret-ref.ts','packages/contracts/src/security.ts','x/environment.ts'])expect(secretLike(path),path).toBe(false);
 });

 it('generates package.json from the lockfile: exact versions, required peers, tsx, no install scripts, no workspace or web libraries',async()=>{
  const {packageJson,dependencies,bundled}=await generatePackageJson({version:'1.2.3-test.1',files,platforms:['darwin-arm64','linux-x64']});
  const lock=await lockfileVersions();
  const root=JSON.parse(await readFile(join(repoRoot,'package.json'),'utf8')) as {dependencies:Record<string,string>;engines:{node:string}};
  expect(packageJson).toMatchObject({name:PACKAGE_NAME,version:'1.2.3-test.1',type:'module',bin:{agentos:'bin/agentos.mjs'},engines:{node:root.engines.node}});
  // Only the publish guard; nothing that npm runs on install.
  expect(Object.keys(packageJson.scripts as object)).toEqual(['prepublishOnly']);
  expect(packageJson.optionalDependencies).toEqual({[platformPackageName('darwin-arm64')]:'1.2.3-test.1',[platformPackageName('linux-x64')]:'1.2.3-test.1'});
  for(const [name,version] of Object.entries(dependencies)){
   expect(version,name).toMatch(/^\d+\.\d+\.\d+/);
   const locked=lock.versions.get(name);
   if(locked)expect(version,name+' = lockfile').toBe(locked);
  }
  expect(dependencies.tsx).toBe(lock.versions.get('tsx'));
  for(const excluded of ['react','react-dom','@xterm/xterm','@tanstack/react-query','vite','vitest','typescript','@agent-os/contracts','@nvidia/openshell-sdk','@openai/codex'])expect(dependencies,excluded).not.toHaveProperty([excluded]);
  // The vendored SDK ships under vendor/ (never fetched from a registry); its own dependencies are installed next to it.
  expect(bundled).toEqual(['@nvidia/openshell-sdk']);
  expect(dependencies['@connectrpc/connect']).toMatch(/^2\./);
  // The peer pnpm resolved, not whatever npm would hoist (better-call 1.4.9 broke @better-auth/oauth-provider's exact peer).
  expect(dependencies['better-call']).toBe('1.4.5');
  expect(Object.keys(root.dependencies).filter(name=>!name.startsWith('@agent-os/')&&!(name in dependencies))).toContain('react');
 });

 it('reads pnpm peer suffixes',()=>{
  const full='1.7.14(@better-auth/core@1.7.14(@better-auth/utils@0.5.1))(better-call@1.4.4(zod@4.6.7))';
  expect([...peerGroups(full)]).toEqual([['@better-auth/core','1.7.14(@better-auth/utils@0.5.1)'],['better-call','1.4.4(zod@4.6.7)']]);
  expect(baseVersion(full)).toBe('1.7.14');
 });
});

describe('built package and manifest',()=>{
 let base:string,result:BuildResult,natives:string;
 beforeAll(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-npm-build-'));
  // Fake helpers for linux-x64 (the real ones are built by cargo; see docs/release.md).
  natives=join(base,'natives');await mkdir(natives,{recursive:true});
  for(const binary of nativeBinaries['linux-x64']){await writeFile(join(natives,binary.file),'#!/bin/sh\necho '+binary.file+'\n');await chmod(join(natives,binary.file),0o755);}
  result=await buildNpmPackage({out:join(base,'dist'),version:'9.9.9-test.1',skipWeb:true,platforms:['linux-x64'],nativeDirs:{'linux-x64':natives}});
 },180_000);
 afterAll(async()=>{await rm(base,{recursive:true,force:true});});

 it('writes manifest.json with every file hash, the package.json hash and the source hash',async()=>{
  const manifest=PackageManifest.parse(JSON.parse(await readFile(join(result.mainDir,'manifest.json'),'utf8')));
  expect(manifest).toMatchObject({name:PACKAGE_NAME,version:'9.9.9-test.1',platforms:['linux-x64']});
  expect(manifest.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  expect(manifest.files).toHaveProperty(['bin/agentos.mjs']);
  expect(manifest.files).toHaveProperty(['scripts/rescue-runtime.mjs']);
  expect(manifest.files).toHaveProperty(['scripts/rescue-launcher.sh']);
  expect(manifest.files).not.toHaveProperty(['scripts/rescue-runtime.d.mjs']);
  expect(manifest.files).toHaveProperty(['apps/web/dist/index.html']);
  expect(manifest.files).toHaveProperty(['vendor/openshell-sdk/package.json']);
  expect(Object.keys(manifest.files).filter(path=>path.startsWith('tests/')||path==='package.json'||path==='manifest.json')).toEqual([]);
  // "format" first: install-method detection reads only the start of the file.
  expect((await readFile(join(result.mainDir,'manifest.json'),'utf8')).slice(0,40)).toMatch(/^\{\s*"format": "agentos-package\/1"/);
  expect((await stat(join(result.mainDir,'bin','agentos.mjs'))).mode&0o111).not.toBe(0);
 });

 it('verifies a pristine release and names what was changed, removed or re-declared',async()=>{
  expect(await verifyManifest(result.mainDir)).toMatchObject({ok:true,version:'9.9.9-test.1'});
  const copy=join(base,'tampered');
  await cp(result.mainDir,copy,{recursive:true});
  await writeFile(join(copy,'scripts','services.ts'),'// changed\n');
  await rm(join(copy,'scripts','agentos.ts'));
  const pkg=JSON.parse(await readFile(join(copy,'package.json'),'utf8')) as {dependencies:Record<string,string>};pkg.dependencies.evil='1.0.0';await writeFile(join(copy,'package.json'),JSON.stringify(pkg));
  const verdict=await verifyManifest(copy);
  expect(verdict.ok).toBe(false);
  expect(verdict.problems).toEqual(expect.arrayContaining([{path:'scripts/services.ts',problem:'changed'},{path:'scripts/agentos.ts',problem:'missing'},{path:'package.json',problem:'package.json'}]));
 },60_000);

 it('makes a platform package with os/cpu and the helpers, and the installer copies them owner-only into .build/',async()=>{
  const dir=result.platformDirs['linux-x64']!;
  const pkg=JSON.parse(await readFile(join(dir,'package.json'),'utf8')) as Record<string,unknown>;
  expect(pkg).toMatchObject({name:platformPackageName('linux-x64'),version:'9.9.9-test.1',os:['linux'],cpu:['x64']});
  expect(Object.keys(pkg.scripts as object)).toEqual(['prepublishOnly']);
  // As npm lays out an optional dependency: <root>/node_modules/<platform package>.
  const release=join(base,'release');
  await cp(result.mainDir,release,{recursive:true});
  await cp(dir,join(release,'node_modules',...platformPackageName('linux-x64').split('/')),{recursive:true});
  const report=await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}});
  expect(report.missing).toEqual([]);
  expect(report.installed.sort()).toEqual(nativeBinaries['linux-x64'].map(binary=>binary.file).sort());
  const scannerPath=join(release,'.build','disk-scan','agentos-diskscan');
  expect((await stat(scannerPath)).mode&0o777).toBe(0o700);
  const scannerSource=join(release,'node_modules',...platformPackageName('linux-x64').split('/'),'bin','agentos-diskscan');
  expect(JSON.parse(await readFile(join(dir,'manifest.json'),'utf8')).files['bin/agentos-diskscan']).toMatch(/^[a-f0-9]{64}$/);
  const bridge=await stat(join(release,'.build','host-bridge','host-bridge'));
  expect(bridge.mode&0o777).toBe(0o700);
  expect((await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}})).unchanged.length).toBe(nativeBinaries['linux-x64'].length);
  // A helper that does not match the platform manifest is refused.
  await writeFile(join(release,'node_modules',...platformPackageName('linux-x64').split('/'),'bin','host-pty'),'tampered');
  await rm(join(release,'.build','host-pty','host-pty'));
  const refused=await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}});
  expect(refused.problems.join(' ')).toContain('host-pty');
  expect(await lstat(join(release,'.build','host-pty','host-pty')).then(()=>true,()=>false)).toBe(false);
  const runnerPath=join(release,'.build','job-runner','job-runner');
  await chmod(runnerPath,0o600);
  expect((await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}})).installed).toContain('job-runner');
  expect((await lstat(runnerPath)).mode&0o777).toBe(0o700);
  await writeFile(join(release,'node_modules',...platformPackageName('linux-x64').split('/'),'bin','job-runner'),'tampered runner');
  await rm(join(release,'.build','job-runner','job-runner'));
  const refusedRunner=await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}});
  expect(refusedRunner.problems.join(' ')).toContain('job-runner');
  expect(await lstat(join(release,'.build','job-runner','job-runner')).then(()=>true,()=>false)).toBe(false);
  await rm(join(release,'node_modules',...platformPackageName('linux-x64').split('/'),'manifest.json'));
  const unverified=await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}});
  expect(unverified.problems.join(' ')).toContain('manifest.json');
  expect(await lstat(runnerPath).then(()=>true,()=>false)).toBe(false);
  await cp(join(dir,'manifest.json'),join(release,'node_modules',...platformPackageName('linux-x64').split('/'),'manifest.json'));
  await writeFile(scannerSource,'tampered scanner');await rm(scannerPath);
  const refusedScanner=await materializeNatives(release,PACKAGE_NAME,{platform:'linux-x64',env:{}});
  expect(refusedScanner.problems.join(' ')).toContain('agentos-diskscan');
  expect(await lstat(scannerPath).then(()=>true,()=>false)).toBe(false);
  // Without any platform package: nothing installed, doctor names what is missing.
  const bare=join(base,'bare');await cp(result.mainDir,bare,{recursive:true});
  expect((await materializeNatives(bare,PACKAGE_NAME,{platform:'linux-x64',env:{}})).missing.map(item=>item.file)).toContain('host-bridge');
 },60_000);

 it('rejects a release build whose native inputs lack the disk scanner',async()=>{
  const incomplete=join(base,'incomplete');await cp(natives,incomplete,{recursive:true});
  await rm(join(incomplete,'agentos-diskscan'),{force:true});
  await expect(buildNpmPackage({out:join(base,'missing-scanner'),version:'9.9.9-test.1',skipWeb:true,platforms:['linux-x64'],nativeDirs:{'linux-x64':incomplete}})).rejects.toThrow(/필수.*agentos-diskscan/);
 },60_000);

 it('links the workspace packages and the vendored SDK, idempotently',async()=>{
  const release=join(base,'links');await cp(result.mainDir,release,{recursive:true});
  const linked=await linkWorkspace(release);
  expect(linked).toEqual(expect.arrayContaining(['@agent-os/contracts','@agent-os/db','@agent-os/runtime','@nvidia/openshell-sdk']));
  expect(await readlink(join(release,'node_modules','@agent-os','contracts'))).toBe(join('..','..','packages','contracts'));
  expect(await readlink(join(release,'node_modules','@nvidia','openshell-sdk'))).toBe(join('..','..','vendor','openshell-sdk'));
  expect(await linkWorkspace(release)).toEqual([]);
 });
});

describe('install root and install method',()=>{
 let base:string;
 beforeAll(async()=>{base=await mkdtemp(join(tmpdir(),'aos-npm-root-'));});
 afterAll(async()=>{await rm(base,{recursive:true,force:true});});

 it('names the active release through <home>/current and leaves other paths alone',async()=>{
  const home=join(base,'home'),release=join(home,'releases','1.0.0','lib','node_modules','@agentos-ai','agentos'),old=join(home,'releases','0.9.0','lib','node_modules','@agentos-ai','agentos');
  await mkdir(release,{recursive:true});await mkdir(old,{recursive:true});
  expect(logicalInstallRoot(release+'/')).toBe(release+'/');// no current link yet
  await symlink(join('releases','1.0.0','lib','node_modules','@agentos-ai','agentos'),join(home,'current'));
  expect(logicalInstallRoot(release+'/')).toBe(join(home,'current')+'/');
  expect(logicalInstallRoot(release)).toBe(join(home,'current'));
  expect(logicalInstallRoot(old+'/')).toBe(old+'/');
  expect(logicalInstallRoot('/Users/me/code/agent-os/')).toBe('/Users/me/code/agent-os/');
 });

 it('starts entries named through <home>/current as the main module (main-module checks under the link)',async()=>{
  const home=join(base,'entry-home'),release=join(home,'releases','1.0.0','lib','node_modules','agentos');
  await mkdir(join(release,'scripts'),{recursive:true});
  // The same check scripts/agent-os.ts and apps/control/src/main.ts use.
  await writeFile(join(release,'scripts','entry.mjs'),"import {pathToFileURL} from 'node:url';\nif(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)console.log('main ran');\n");
  await symlink(join('releases','1.0.0','lib','node_modules','agentos'),join(home,'current'));
  const current=join(home,'current'),entry=join(current,'scripts','entry.mjs');
  expect(entryNodeFlags(current)).toEqual(['--preserve-symlinks-main']);
  expect(entryNodeFlags(current+'/')).toEqual(['--preserve-symlinks-main']);
  expect(entryNodeFlags(await realpath(release))).toEqual([]);// a real root (a checkout) gets nothing: its unit stays unchanged
  expect(execFileSync(process.execPath,[entry],{encoding:'utf8'}).trim()).toBe('');// the bug: the entry exits without a word
  expect(execFileSync(process.execPath,[...entryNodeFlags(current),entry],{encoding:'utf8'}).trim()).toBe('main ran');
 });

 it('tells an npm install from a checkout by manifest.json, with the environment override',()=>{
  const files:Record<string,string>={'/pkg/manifest.json':'{\n "format": "agentos-package/1",\n "name": "x"'};
  const readText=(path:string)=>files[path]??null;
  expect(detectInstallMethod({env:{},readText,installRoot:'/pkg'})).toBe('npm');
  expect(detectInstallMethod({env:{},readText,installRoot:'/checkout'})).toBe('source');
  expect(detectInstallMethod({env:{AGENTOS_INSTALL_METHOD:'npm'},readText,installRoot:'/checkout'})).toBe('npm');
  expect(detectInstallMethod({env:{AGENTOS_INSTALL_METHOD:'source'},readText,installRoot:'/pkg'})).toBe('source');
  // Someone else's manifest.json is not ours.
  expect(detectInstallMethod({env:{},readText:()=>'{"name":"other","format":"x"}',installRoot:'/x'})).toBe('source');
  // This working copy is a checkout.
  expect(detectInstallMethod({env:{},readText:path=>{try{return readFileSync(path,'utf8');}catch{return null;}},installRoot:repoRoot})).toBe('source');
 });
});


it('tarsus-login-service-current: renders login services through current even when rendered from an older package root',async()=>{
 const {renderLaunchAgent,renderSystemdUnit}=await import('../../scripts/services.ts');
 const home=join(tmpdir(),'test-agentos-home'),old=join(home,'releases','0.1.55','lib','node_modules','@agentos-ai','agentos');
 const config={home,privateDir:join(home,'private')};
 const launch=renderLaunchAgent(config,{},{root:old});
 const unit=renderSystemdUnit(config as Parameters<typeof renderSystemdUnit>[0],{userHome:home},{root:old});
 for(const text of [launch,unit]){
  expect(text).not.toContain(old);
  expect(text).toContain(join(home,'current','scripts','agent-os.ts'));
  expect(text).toContain('--preserve-symlinks-main');
 }
 expect(launch).toContain('<key>WorkingDirectory</key><string>'+join(home,'current')+'</string>');
 expect(unit).toContain('WorkingDirectory='+join(home,'current'));
});
