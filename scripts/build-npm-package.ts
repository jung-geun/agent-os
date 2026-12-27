import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmod,copyFile,cp,lstat,mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {parseAllDocuments} from 'yaml';
import {emitJavaScript,verifyEmitted} from './build-js.ts';
import {PACKAGE_MANIFEST_FORMAT,PACKAGE_NAME,PackageVersion,nativeBinaries,packagePlatforms,platformPackageName,type PackageManifest,type PackagePlatform,type PlatformManifest} from '../packages/contracts/src/npm-package.ts';

/*
 * Builds AgentOS as npm packages (docs/release.md). Nothing is published: the result is dist/npm/<dir>/ and, with --pack, the
 * tarballs `npm pack` makes of them.
 *
 *   tsx scripts/build-npm-package.ts [--version 0.1.0] [--name @scope/agentos] [--platforms darwin-arm64,linux-arm64] [--pack]
 *                                    [--out dist/npm] [--skip-web] [--skip-native] [--native-dir PLATFORM=DIR] [--channel-note TEXT]
 *
 * Main package (dist/npm/<name without scope>/):
 *  - the runtime sources as they run today (TypeScript through the tsx loader, like the LaunchAgent and the systemd unit):
 *    apps/control/src, apps/host-bridge/src, packages/* (linked as node_modules/@agent-os/* by the installer, not by npm),
 *    the scripts the CLI and the services use, the runtime parts of infra/, and the prebuilt web console (apps/web/dist);
 *  - package.json written here (the repository's own package.json is never changed): only the dependencies the shipped files
 *    import or name, at the exact versions pnpm-lock.yaml resolved (and the required peers pnpm resolved with them), plus tsx
 *    (the loader the services run under). The vendored OpenShell SDK (not on npm) ships as vendor/openshell-sdk after its lockfile
 *    integrity is checked and is linked as node_modules/@nvidia/openshell-sdk by the installer, never fetched from a registry;
 *  - no install scripts: bin/agentos.mjs (scripts/npm-package/launcher.mjs) and `agentos setup` do the first-run work;
 *  - manifest.json: sha256 of every file, version, build time, source hash (agentos doctor / agentos update verify it).
 * Platform packages (<name>-<os>-<arch>, optionalDependencies with os/cpu): the native helpers, built here — darwin-arm64 with
 * cargo + swiftc on this Mac, linux-* with cargo in the rust:1-bookworm container (docker; linux-x64 under emulation).
 * --native-dir PLATFORM=DIR takes helpers already built elsewhere instead (a folder holding host-bridge, host-pty, …): the Docker
 * image build (infra/docker/agentos/Containerfile) compiles them with cargo in its own rust stage, where there is no docker to call.
 */

const run=promisify(execFile);
export const repoRoot=fileURLToPath(new URL('../',import.meta.url));
const sha256=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');

/** scripts/ that only build, test or release AgentOS; they are not needed where it runs. */
export const devOnlyScripts=new Set(['build-npm-package.ts','build-js.ts','build-host-bridge.ts','build-host-pty.ts','build-job-runner.ts','build-supervisor.ts','build-metrics.ts','build-vz.ts','build-exec-sandbox.ts','build-cargo.ts','build-os-image.ts',
 'images-smoke.ts','desktop-mac-build.sh','make-bot-assets.sh','linux-test.Containerfile','linux-test.sh','linux-remote-test.sh','linux-install-check.sh',
 'sync-dev-branch.sh','sync-dev-branch.allow','install-linux.sh','npm-package','build-release-bundle.ts','install.sh',
 'build-agentos-go.sh','build-disk-scan.sh','disk-scan-bench.ts']);
/** infra/ sources of native helpers (shipped built, in the platform packages), of the OS image (its own edition), of the Docker image
 * (infra/docker: built from this package, not part of it) and the GitHub workflow sources (infra/github, copied to .github by
 * scripts/sync-dev-branch.sh). */
export const devOnlyInfra=new Set(['host-tools','native-exec-sandbox','os','vz','docker-bake.hcl','docker','github','agentos-go','disk-scan']);
/** Root files that go in. */
export const rootFiles=['README.md','CHANGELOG.md','DEPLOYMENT.md','tsconfig.json'] as const;
/** Front-end libraries: compiled into apps/web/dist, never imported at run time. */
const webOnly=new Set(['react','react-dom','react-router','@tanstack/react-query','@xterm/xterm','@xterm/addon-fit','highlight.js','@mermaid-js/tiny']);
/** Bundled (not on the public registry): name → vendor tarball relative to the repository or ~/code/agent-os. */
const bundled:Record<string,string>={'@nvidia/openshell-sdk':'vendor/openshell-sdk-0.1.6.tgz'};
/** Loaded by path, never imported: the services start `node --import node_modules/tsx/dist/loader.mjs …`. */
const alwaysRuntime=['tsx'];

const isTest=(name:string)=>/\.test\.(ts|tsx|mjs|js)$/.test(name)||name==='__tests__'||name==='__fixtures__';
/** Editor/patch leftovers and what `npm pack` always leaves out (*.orig, *.swp, ._*, npm-debug.log, config.gypi, …). */
export const junk=(name:string)=>/\.(orig|rej|bak|swp|swo|tmp)$/.test(name)||name.endsWith('~')||name.startsWith('._')||['npm-debug.log','config.gypi','package-lock.json','yarn.lock'].includes(name);
/** A file that must never be in a package (a credential or a local environment). The build stops when one is found. */
export const secretLike=(path:string)=>{const name=path.split('/').at(-1)!.toLowerCase();return /^\.env(\.|$)/.test(name)||/\.(pem|key|p12|pfx|keychain)$/.test(name)||/^id_(rsa|ed25519|ecdsa)/.test(name)||name==='.npmrc'||name==='credentials.json'||/^secrets?\./.test(name);};

async function walk(root:string,relativeDir:string,skip:(path:string,name:string,isDir:boolean)=>boolean,into:string[]){
 let names:string[];
 try{names=(await readdir(join(root,relativeDir))).sort();}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
 for(const name of names){
  const path=relativeDir?relativeDir+'/'+name:name,info=await lstat(join(root,path));
  if(name.startsWith('.')||name==='node_modules'||name==='target'||isTest(name)||junk(name))continue;
  if(info.isSymbolicLink())continue;
  if(skip(path,name,info.isDirectory()))continue;
  if(info.isDirectory())await walk(root,path,skip,into);
  else if(info.isFile())into.push(path);
 }
}
/** The source files of the main package (relative paths, sorted). apps/web/dist is added separately (built fresh). */
export async function collectSourceFiles(root=repoRoot):Promise<string[]>{
 const files:string[]=[];
 await walk(root,'apps/control/src',()=>false,files);
 await walk(root,'apps/host-bridge/src',()=>false,files);
 // packages/openclaw-main-bridge holds only a pnpm link; every other package is shipped whole.
 await walk(root,'packages',path=>path==='packages/openclaw-main-bridge',files);
 await walk(root,'scripts',(path,name)=>path.split('/').length===2&&devOnlyScripts.has(name),files);
 await walk(root,'infra',(path,name)=>path.split('/').length===2&&devOnlyInfra.has(name),files);
 for(const file of rootFiles)if(await lstat(join(root,file)).then(info=>info.isFile(),()=>false))files.push(file);
 const secrets=files.filter(secretLike);
 if(secrets.length)throw new Error('비밀로 보이는 파일이 패키지에 들어가려 합니다: '+secrets.join(', '));
 return files.sort();
}

/** Root dependency name → the version pnpm-lock.yaml resolved (peer suffixes removed). */
/** Top-level `(name@version(...))` groups of a pnpm version string: the peers pnpm resolved for that package. */
export function peerGroups(full:string):Map<string,string>{
 const groups=new Map<string,string>();let depth=0,start=-1;
 for(let index=0;index<full.length;index++){
  const char=full[index];
  if(char==='('){if(depth===0)start=index+1;depth++;}
  else if(char===')'){depth--;if(depth===0&&start>=0){const group=full.slice(start,index),at=group.indexOf('@',1);if(at>0)groups.set(group.slice(0,at),group.slice(at+1));start=-1;}}
 }
 return groups;
}
export const baseVersion=(full:string)=>full.replace(/\(.*$/,'');
export async function lockfileVersions(root=repoRoot):Promise<{versions:Map<string,string>;full:Map<string,string>;integrity:Map<string,string>;snapshots:Map<string,Record<string,string>>;peers:Map<string,{peers:Record<string,string>;optional:Set<string>}>}>{
 const docs=parseAllDocuments(await readFile(join(root,'pnpm-lock.yaml'),'utf8')).map(doc=>doc.toJS() as Record<string,unknown>|null);
 const doc=docs.find(item=>(item?.importers as Record<string,{dependencies?:unknown}>|undefined)?.['.']?.dependencies);
 if(!doc)throw new Error('pnpm-lock.yaml에서 루트 의존성을 찾지 못했습니다');
 const importer=(doc.importers as Record<string,{dependencies:Record<string,{specifier:string;version:string}>;devDependencies?:Record<string,{specifier:string;version:string}>}>)['.']!;
 const versions=new Map<string,string>(),full=new Map<string,string>();
 for(const [name,entry] of Object.entries({...importer.devDependencies??{},...importer.dependencies})){versions.set(name,baseVersion(String(entry.version)));full.set(name,String(entry.version));}
 const peers=new Map<string,{peers:Record<string,string>;optional:Set<string>}>();
 for(const [key,value] of Object.entries((doc.packages??{}) as Record<string,{peerDependencies?:Record<string,string>;peerDependenciesMeta?:Record<string,{optional?:boolean}>}>))
  if(value?.peerDependencies)peers.set(key,{peers:value.peerDependencies,optional:new Set(Object.entries(value.peerDependenciesMeta??{}).filter(([,meta])=>meta?.optional).map(([name])=>name))});
 const integrity=new Map<string,string>();
 for(const [key,value] of Object.entries((doc.packages??{}) as Record<string,{resolution?:{integrity?:string}}>))if(value?.resolution?.integrity)integrity.set(key,value.resolution.integrity);
 const snapshots=new Map<string,Record<string,string>>();
 for(const [key,value] of Object.entries((doc.snapshots??{}) as Record<string,{dependencies?:Record<string,string>}>))snapshots.set(key,Object.fromEntries(Object.entries(value?.dependencies??{}).map(([name,version])=>[name,String(version).replace(/\(.*$/,'')])));
 return {versions,full,integrity,snapshots,peers};
}

/** Bare package names the files import or name in quotes ('pkg', "pkg/sub", import('pkg')), limited to `candidates`. */
export async function referencedPackages(root:string,files:readonly string[],candidates:Iterable<string>):Promise<Set<string>>{
 const wanted=new Set(candidates),found=new Set<string>();
 for(const file of files){
  if(!/\.(ts|tsx|mjs|cjs|js|json|sh)$/.test(file))continue;
  const text=await readFile(join(root,file),'utf8');
  for(const match of text.matchAll(/['"`](@[a-z0-9][\w.-]*\/[\w.-]+|[a-z0-9][\w.-]*)(?:\/[^'"`\s]*)?['"`]/g)){
   if(wanted.has(match[1]!))found.add(match[1]!);
  }
 }
 return found;
}

/** bundled: vendored packages (not on a registry) shipped as vendor/<dir> and linked as node_modules/<name> by the installer. */
export interface GeneratedPackage {packageJson:Record<string,unknown>;dependencies:Record<string,string>;bundled:string[]}
/** The package.json of the main package: exact versions from the lockfile, the platform packages as optional dependencies. */
export async function generatePackageJson(options:{root?:string;name?:string;version:string;files:readonly string[];platforms:readonly PackagePlatform[]}):Promise<GeneratedPackage>{
 const root=options.root??repoRoot,name=options.name??PACKAGE_NAME;
 const rootPackage=JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {dependencies:Record<string,string>;engines?:{node?:string};description?:string;license?:string};
 const lock=await lockfileVersions(root);
 const candidates=Object.keys(rootPackage.dependencies).filter(dep=>!dep.startsWith('@agent-os/')&&!webOnly.has(dep));
 const used=await referencedPackages(root,options.files,candidates);
 const dependencies:Record<string,string>={};
 for(const dep of [...used,...alwaysRuntime].sort()){
  const version=lock.versions.get(dep);
  if(!version)throw new Error(dep+'의 lockfile 버전을 찾지 못했습니다');
  if(version.startsWith('file:')){
   const bundledVersion=/-(\d+\.\d+\.\d+[^/]*)\.tgz$/.exec(version)?.[1];
   if(!bundled[dep]||!bundledVersion)throw new Error(dep+'는 파일 의존성인데 묶는 방법이 정해져 있지 않습니다: '+version);
   // Shipped under vendor/ and linked into node_modules by the installer (like packages/): never fetched from a registry.
   // (npm's bundleDependencies would treat its dependencies as bundled too and leave them empty.)
   // The vendored package's own dependencies, at the versions pnpm resolved for it, so they install next to it.
   for(const [child,childVersion] of Object.entries(lock.snapshots.get(dep+'@'+version)??{}))if(!dependencies[child]&&!rootPackage.dependencies[child])dependencies[child]=childVersion;
   continue;
  }
  if(!/^\d+\.\d+\.\d+/.test(version))throw new Error(dep+'의 lockfile 버전을 쓸 수 없습니다: '+version);
  dependencies[dep]=version;
 }
 // Required peers, at the version pnpm resolved for each consumer: npm would otherwise hoist another release of the peer
 // (better-call 1.4.9 instead of the 1.4.4 @better-auth/oauth-provider demands) and the tree would differ from the tested one.
 const queue=[...Object.keys(dependencies)].map(dep=>[dep,lock.full.get(dep)??dependencies[dep]!] as const);
 while(queue.length){
  const [dep,fullVersion]=queue.shift()!;
  const info=lock.peers.get(dep+'@'+baseVersion(fullVersion));if(!info)continue;
  const resolved=peerGroups(fullVersion);
  for(const peer of Object.keys(info.peers)){
   if(info.optional.has(peer)||dependencies[peer]||peer.startsWith('@agent-os/'))continue;
   const version=resolved.get(peer);if(!version)continue;
   dependencies[peer]=baseVersion(version);queue.push([peer,version]);
  }
 }
 const sorted=Object.fromEntries(Object.entries(dependencies).sort(([a],[b])=>a.localeCompare(b)));
 const vendored=Object.keys(bundled).filter(dep=>lock.versions.get(dep)?.startsWith('file:')&&used.has(dep));
 const packageJson:Record<string,unknown>={
  name,version:options.version,
  description:'AgentOS — 내 컴퓨터에서 도는 개인 에이전트 OS (macOS·Linux 네이티브 에디션)',
  license:rootPackage.license??'UNLICENSED',
  type:'module',
  bin:{agentos:'bin/agentos.mjs'},
  engines:{node:rootPackage.engines?.node??'>=24.22.1 <25'},
  os:['darwin','linux'],
  // Only the publish guard: nothing runs on install.
  scripts:{prepublishOnly:'node bin/publish-guard.mjs'},
  dependencies:sorted,
  ...options.platforms.length?{optionalDependencies:Object.fromEntries(options.platforms.map(platform=>[platformPackageName(platform,name),options.version]))}:{},
  publishConfig:{access:'public'},
  homepage:'https://jung-geun.github.io/agent-os/',
 };
 return {packageJson,dependencies:sorted,bundled:vendored};
}

async function filesUnder(root:string,base=''):Promise<string[]>{
 const out:string[]=[];
 for(const name of (await readdir(join(root,base))).sort()){
  const path=base?base+'/'+name:name,info=await lstat(join(root,path));
  if(info.isDirectory())out.push(...await filesUnder(root,path));else if(info.isFile())out.push(path);
 }
 return out;
}
/** sha256 of every file under `dir` except package.json and manifest.json. */
export async function hashTree(dir:string):Promise<Record<string,string>>{
 const files:Record<string,string>={};
 for(const path of await filesUnder(dir)){if(path==='package.json'||path==='manifest.json')continue;files[path]=sha256(await readFile(join(dir,path)));}
 return files;
}
export async function sourceHash(root:string,files:readonly string[]){
 const lines:string[]=[];
 for(const file of [...files].sort())lines.push(file+'\0'+sha256(await readFile(join(root,file))));
 return sha256(lines.join('\n'));
}

async function findVendor(root:string,path:string){
 for(const candidate of [join(root,path),join(homedir(),'code','agent-os',path)])if(await stat(candidate).then(info=>info.isFile(),()=>false))return candidate;
 throw new Error(path+'를 찾지 못했습니다 (작업 사본에도 ~/code/agent-os에도 없음)');
}

export interface BuildOptions {root?:string;out?:string;name?:string;version?:string;platforms?:PackagePlatform[];skipWeb?:boolean;skipNative?:boolean;pack?:boolean;log?:(line:string)=>void;nativeDirs?:Partial<Record<PackagePlatform,string>>}
export interface BuildResult {mainDir:string;platformDirs:Partial<Record<PackagePlatform,string>>;tarballs:string[];files:number;unpackedBytes:number;dependencies:Record<string,string>;manifest:PackageManifest}

export async function buildNpmPackage(options:BuildOptions={}):Promise<BuildResult>{
 const root=options.root??repoRoot,name=options.name??PACKAGE_NAME,log=options.log??(()=>{});
 const rootPackage=JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {version:string};
 const version=PackageVersion.parse(options.version??rootPackage.version);
 const out=resolve(options.out??join(root,'dist','npm')),dirName=name.split('/').at(-1)!;
 const mainDir=join(out,dirName);
 await rm(mainDir,{recursive:true,force:true});await mkdir(mainDir,{recursive:true});
 const sources=await collectSourceFiles(root);
 for(const file of sources){await mkdir(dirname(join(mainDir,file)),{recursive:true});await copyFile(join(root,file),join(mainDir,file));const info=await stat(join(root,file));if(info.mode&0o111)await chmod(join(mainDir,file),0o755);}
 // The web console, built fresh into a temporary folder (the working copy's apps/web/dist is left alone) unless --skip-web.
 let web=join(root,'apps','web','dist'),webTemp:string|undefined;
 if(!options.skipWeb){
  webTemp=await mkdtemp(join(tmpdir(),'agentos-web-'));
  log('웹 콘솔 빌드 (vite) …');
  await run(process.execPath,[join(root,'node_modules','vite','bin','vite.js'),'build','--config',join(root,'apps','web','vite.config.ts'),'--outDir',webTemp,'--emptyOutDir','--logLevel','warn'],{cwd:root,maxBuffer:32*1024*1024,timeout:600_000});
  web=webTemp;
 }
 if(!await stat(join(web,'index.html')).then(()=>true,()=>false))throw new Error('웹 빌드 결과가 없습니다: '+web+' (--skip-web 이면 apps/web/dist 가 있어야 합니다)');
 await cp(web,join(mainDir,'apps','web','dist'),{recursive:true});
 if(webTemp)await rm(webTemp,{recursive:true,force:true});
 // Compiled output next to the sources (scripts/build-js.ts): the services start it without tsx; the TypeScript stays for source maps,
 // user-plugin imports and a rollback to a tsx-started release. A stale or missing output stops the build.
 log('JavaScript 변환 (esbuild, 파일별) …');
 await emitJavaScript(mainDir,{root,log});
 await mkdir(join(mainDir,'bin'),{recursive:true});
 await copyFile(join(root,'scripts','npm-package','launcher.mjs'),join(mainDir,'bin','agentos.mjs'));await chmod(join(mainDir,'bin','agentos.mjs'),0o755);
 await copyFile(join(root,'scripts','npm-package','publish-guard.mjs'),join(mainDir,'bin','publish-guard.mjs'));

 // Platform packages first: the main package lists only the ones that were built.
 const platforms=options.skipNative?[]:(options.platforms??[]);
 const platformDirs:Partial<Record<PackagePlatform,string>>={};
 for(const platform of platforms){
  const binaries=options.nativeDirs?.[platform]??await buildNatives(root,out,platform,log);
  platformDirs[platform]=await writePlatformPackage(out,name,version,platform,binaries);
 }
 const generated=await generatePackageJson({root,name,version,files:sources,platforms:Object.keys(platformDirs) as PackagePlatform[]});
 for(const dep of generated.bundled){
  const tarball=await findVendor(root,bundled[dep]!);
  const lock=await lockfileVersions(root),expected=[...lock.integrity].find(([key])=>key.startsWith(dep+'@file:'))?.[1];
  const actual='sha512-'+createHash('sha512').update(await readFile(tarball)).digest('base64');
  if(!expected||expected!==actual)throw new Error(dep+' 묶음 tarball의 무결성이 lockfile과 다릅니다');
  const target=join(mainDir,'vendor',dep.split('/').at(-1)!);
  await mkdir(target,{recursive:true});
  await run('tar',['-xzf',tarball,'-C',target,'--strip-components=1'],{maxBuffer:4*1024*1024});
 }
 const packageText=JSON.stringify(generated.packageJson,null,2)+'\n';
 await writeFile(join(mainDir,'package.json'),packageText);
 // The emitted files are checked last, with the root package.json in place (JSON imports), right before the manifest hashes them.
 const emitProblems=await verifyEmitted(mainDir);
 if(emitProblems.length)throw new Error('변환 결과가 맞지 않습니다: '+emitProblems.slice(0,8).join('; '));
 const manifest:PackageManifest={format:PACKAGE_MANIFEST_FORMAT,name,version,builtAt:new Date().toISOString(),sourceHash:await sourceHash(root,sources),
  node:String((generated.packageJson.engines as {node:string}).node),packageJson:sha256(packageText),platforms:Object.keys(platformDirs) as PackagePlatform[],files:await hashTree(mainDir)};
 await writeFile(join(mainDir,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
 const all=await filesUnder(mainDir);let unpackedBytes=0;for(const file of all)unpackedBytes+=(await stat(join(mainDir,file))).size;
 const tarballs:string[]=[];
 if(options.pack){
  for(const dir of [...Object.values(platformDirs),mainDir]){
   const {stdout}=await run('npm',['pack','--json','--pack-destination',out],{cwd:dir,maxBuffer:64*1024*1024,timeout:300_000,env:{...process.env,npm_config_ignore_scripts:'true'}});
   const info=JSON.parse(stdout) as {filename:string;files:{path:string}[]}[];
   // What npm actually packed must be exactly what the manifest lists (npm has its own ignore rules).
   const packed=new Set(info[0]!.files.map(file=>file.path)),listed=Object.keys((JSON.parse(await readFile(join(dir,'manifest.json'),'utf8')) as {files:Record<string,string>}).files);
   const dropped=listed.filter(path=>!packed.has(path));
   if(dropped.length)throw new Error(dir+': npm pack이 manifest의 파일을 뺐습니다: '+dropped.slice(0,10).join(', '));
   tarballs.push(join(out,info[0]!.filename.replace(/^@/,'').replace('/','-')));
  }
 }
 return {mainDir,platformDirs,tarballs,files:all.length,unpackedBytes,dependencies:generated.dependencies,manifest};
}

async function writePlatformPackage(out:string,name:string,version:string,platform:PackagePlatform,binaries:string):Promise<string>{
 const packageName=platformPackageName(platform,name),dir=join(out,packageName.split('/').at(-1)!);
 await rm(dir,{recursive:true,force:true});await mkdir(join(dir,'bin'),{recursive:true});
 const missing:string[]=[];
 for(const binary of nativeBinaries[platform]){
  const from=join(binaries,binary.file);
  if(!await stat(from).then(info=>info.isFile(),()=>false)){missing.push(binary.file);continue;}
  await copyFile(from,join(dir,'bin',binary.file));await chmod(join(dir,'bin',binary.file),0o755);
 }
 const required=nativeBinaries[platform].filter(binary=>(binary.required||binary.file==='job-runner'||binary.file==='agentos-diskscan')&&missing.includes(binary.file));
 if(required.length)throw new Error(platform+': 필수 네이티브 도우미가 빌드되지 않았습니다: '+required.map(binary=>binary.file).join(', '));
 const [os,cpu]=platform.split('-') as [string,string];
 await writeFile(join(dir,'package.json'),JSON.stringify({name:packageName,version,description:'AgentOS native helpers for '+platform+' (installed by '+name+')',license:'UNLICENSED',os:[os],cpu:[cpu],
  files:['bin','manifest.json'],scripts:{prepublishOnly:'node -e "process.exit(process.env.AGENTOS_PUBLISH===\'1\'?0:1)"'},publishConfig:{access:'public'}},null,2)+'\n');
 const manifest:PlatformManifest={format:PACKAGE_MANIFEST_FORMAT,name:packageName,version,platform,builtAt:new Date().toISOString(),files:await hashTree(dir)};
 await writeFile(join(dir,'manifest.json'),JSON.stringify(manifest,null,1)+'\n');
 return dir;
}

/** Builds the native helpers of `platform` into <out>/.native/<platform>/ and returns that folder. */
export async function buildNatives(root:string,out:string,platform:PackagePlatform,log:(line:string)=>void):Promise<string>{
 const target=join(out,'.native',platform),cache=join(out,'.cache');
 await mkdir(target,{recursive:true});await mkdir(cache,{recursive:true});
 if(platform==='darwin-arm64'){
  if(process.platform!=='darwin'||process.arch!=='arm64')throw new Error('darwin-arm64 도우미는 Apple Silicon Mac에서만 빌드합니다');
  const cargo=join(homedir(),'.cargo','bin','cargo'),targetDir=join(cache,'target-darwin-arm64');
  log('darwin-arm64: cargo (host-bridge, supervisor, host-pty, job-runner, host-sensors, cache-cleanup, agentos-diskscan) …');
  // The macOS 14 floor the host-tools comments name (infra/host-tools/.cargo/config.toml in the release tree).
  await run(cargo,['build','--release','-j','4','--locked','--offline','--manifest-path',join(root,'infra','host-tools','Cargo.toml'),'--target-dir',targetDir,'-p','host-bridge','-p','supervisor','-p','host-pty','-p','job-runner','-p','host-sensors','-p','cache-cleanup'],
   {cwd:join(root,'infra','host-tools'),timeout:900_000,maxBuffer:8*1024*1024,env:{...process.env,MACOSX_DEPLOYMENT_TARGET:'14.0'}});
  for(const name of ['host-bridge','supervisor','host-pty','job-runner','host-sensors','cache-cleanup']){await copyFile(join(targetDir,'release',name),join(target,name));await chmod(join(target,name),0o755);}
  const diskScanDir=join(root,'infra','disk-scan'),diskScanTarget=join(cache,'target-disk-scan-darwin-arm64');
  await run(cargo,['build','--release','-j','4','--locked','--offline','--target-dir',diskScanTarget],
   {cwd:diskScanDir,timeout:900_000,env:{...process.env,MACOSX_DEPLOYMENT_TARGET:'14.0'}});
  await copyFile(join(diskScanTarget,'release','agentos-diskscan'),join(target,'agentos-diskscan'));
  await chmod(join(target,'agentos-diskscan'),0o755);
  const env={PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:homedir(),TMPDIR:tmpdir(),LANG:'C',LC_ALL:'C'};
  for(const name of ['vz-sandbox-runner','vz-linux-runner']){
   log('darwin-arm64: swiftc + codesign '+name+' …');
   const binary=join(target,name);
   await run('/usr/bin/xcrun',['swiftc','-O','-target','arm64-apple-macos15.0','-framework','Virtualization','-framework','AppKit',join(root,'infra','vz',name+'.swift'),'-o',binary],{timeout:600_000,maxBuffer:8*1024*1024,env});
   await run('/usr/bin/codesign',['--force','--sign','-','--entitlements',join(root,'infra','vz','vz-entitlements.plist'),binary],{timeout:60_000,env});
   await run('/usr/bin/codesign',['--verify','--strict',binary],{timeout:60_000,env});
  }
  return target;
 }
 // Linux: the same crates in the rust:1-bookworm container (Debian 12 glibc 2.36; runs on Fedora, Ubuntu 24.04, Debian 12 and newer).
 // Not plain rust:1: that tag moved to Debian 13 (glibc 2.41), whose binaries may ask for symbols older distributions lack.
 const arch=platform==='linux-arm64'?'linux/arm64':'linux/amd64';
 log(platform+': docker rust:1-bookworm ('+arch+') cargo (host-bridge, supervisor, host-pty, job-runner, native-exec-sandbox, agentos-diskscan) …');
 const script=['set -e',
  'cargo build --release -j 4 --locked --offline --manifest-path /src/host-tools/Cargo.toml --target-dir /cache/target -p host-bridge -p supervisor -p host-pty -p job-runner',
  'cargo build --release -j 4 --locked --offline --manifest-path /src/native-exec-sandbox/Cargo.toml --target-dir /cache/target-sandbox',
  'cargo build --release -j 4 --locked --offline --manifest-path /src/disk-scan/Cargo.toml --target-dir /cache/target-disk-scan',
  'cp /cache/target-disk-scan/release/agentos-diskscan /cache/target/release/host-bridge /cache/target/release/supervisor /cache/target/release/host-pty /cache/target/release/job-runner /cache/target-sandbox/release/native-exec-sandbox /out/',
  // The container runs as root: on a Linux host (GitHub's runners) its files would stay root-owned and the chmod below would fail
  // with EPERM (Docker Desktop on macOS maps ownership, so it never showed there). Hand them, and the cargo cache, back.
  'chmod 755 /out/host-bridge /out/supervisor /out/host-pty /out/job-runner /out/native-exec-sandbox /out/agentos-diskscan',
  'chown -R "$HOST_UID:$HOST_GID" /out /cache'].join('\n');
 const owner=['-e','HOST_UID='+(process.getuid?.()??0),'-e','HOST_GID='+(process.getgid?.()??0)];
 await mkdir(join(cache,'target-'+platform),{recursive:true});
 await run('docker',['run','--rm','--platform',arch,...owner,'-v',join(root,'infra')+':/src:ro','-v',join(cache,'target-'+platform)+':/cache','-v',target+':/out','rust:1-bookworm','sh','-c',script],{timeout:3_600_000,maxBuffer:16*1024*1024});
 for(const name of ['host-bridge','supervisor','host-pty','job-runner','native-exec-sandbox','agentos-diskscan'])await chmod(join(target,name),0o755).catch(async error=>{if((await lstat(join(target,name))).mode&0o111)return;throw error;});
 return target;
}

/** --native-dir values `PLATFORM=DIR` (DIR absolute or relative to the current directory). */
export function parseNativeDirs(values:readonly string[]):Partial<Record<PackagePlatform,string>>{
 const dirs:Partial<Record<PackagePlatform,string>>={};
 for(const value of values){
  const at=value.indexOf('='),platform=value.slice(0,at),dir=value.slice(at+1);
  if(at<1||!dir)throw new Error('--native-dir 는 PLATFORM=DIR 입니다: '+value);
  if(!(packagePlatforms as readonly string[]).includes(platform))throw new Error('알 수 없는 플랫폼: '+platform+' ('+packagePlatforms.join(', ')+')');
  if(dirs[platform as PackagePlatform])throw new Error('--native-dir '+platform+' 를 두 번 줬습니다');
  dirs[platform as PackagePlatform]=resolve(dir);
 }
 return dirs;
}
const humanBytes=(bytes:number)=>bytes>1048576?(bytes/1048576).toFixed(1)+' MB':(bytes/1024).toFixed(0)+' KB';
async function main(argv=process.argv.slice(2)){
 const {values}=parseArgs({args:argv,strict:true,options:{root:{type:'string'},version:{type:'string'},name:{type:'string'},out:{type:'string'},platforms:{type:'string'},pack:{type:'boolean'},'skip-web':{type:'boolean'},'skip-native':{type:'boolean'},'native-dir':{type:'string',multiple:true},help:{type:'boolean'}}});
 if(values.help){console.log('tsx scripts/build-npm-package.ts [--root SOURCE_TREE] [--version X] [--name @scope/name] [--platforms darwin-arm64,linux-arm64,linux-x64] [--pack] [--out dist/npm] [--skip-web] [--skip-native] [--native-dir PLATFORM=DIR (이미 빌드한 네이티브 도우미 폴더; 여러 번)]');return;}
 const platforms=(values.platforms??(process.platform==='darwin'&&process.arch==='arm64'?'darwin-arm64':'')).split(',').map(item=>item.trim()).filter(Boolean);
 for(const platform of platforms)if(!(packagePlatforms as readonly string[]).includes(platform))throw new Error('알 수 없는 플랫폼: '+platform+' ('+packagePlatforms.join(', ')+')');
 const nativeDirs=parseNativeDirs(values['native-dir']??[]);
 for(const platform of Object.keys(nativeDirs))if(!platforms.includes(platform))throw new Error('--native-dir '+platform+'= 는 --platforms 에 없는 플랫폼입니다');
 const started=Date.now();
 const result=await buildNpmPackage({...values.root?{root:resolve(values.root)+'/'}:{},...values.version?{version:values.version}:{},...values.name?{name:values.name}:{},...values.out?{out:values.out}:{},platforms:platforms as PackagePlatform[],skipWeb:Boolean(values['skip-web']),skipNative:Boolean(values['skip-native']),pack:Boolean(values.pack),nativeDirs,log:line=>console.error(line)});
 const sizes:Record<string,string>={};
 for(const tarball of result.tarballs)sizes[tarball]=humanBytes((await stat(tarball)).size);
 console.log(JSON.stringify({package:result.manifest.name,version:result.manifest.version,dir:result.mainDir,files:result.files,unpacked:humanBytes(result.unpackedBytes),
  dependencies:Object.keys(result.dependencies).length,platforms:Object.keys(result.platformDirs),tarballs:sizes,seconds:Math.round((Date.now()-started)/1000)},null,2));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
