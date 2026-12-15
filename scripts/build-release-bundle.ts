import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {lstat,mkdir,readdir,readFile,readlink,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs,promisify} from 'node:util';
import {PackageVersion,hostPackagePlatform,packagePlatforms,platformPackageName,type PackagePlatform} from '../packages/contracts/src/npm-package.ts';
import {buildNpmPackage,repoRoot} from './build-npm-package.ts';
import {verifyManifest} from './agentos-cli/package-release.ts';

/*
 * Release bundles (docs/release.md "C. GitHub 릴리스 번들"): one self-contained archive per platform that scripts/install.sh installs
 * without cloning the repository and without an npm registry.
 *
 *   tsx scripts/build-release-bundle.ts [--version 1.2.3] [--platform darwin-arm64|linux-arm64|linux-x64] [--out dist/release]
 *                                       [--skip-web] [--native-dir DIR] [--npm-docker auto|always|never] [--keep-work]
 *
 * agentos-<version>-<platform>.tar.gz holds one folder, agentos-<version>-<platform>/, laid out exactly like an npm global prefix — the
 * layout of <home>/releases/<version>/ (scripts/agentos-cli/package-release.ts), so the installer only unpacks it there:
 *   bundle.json                                 format, name, version, platform, Node range, build time, source hash
 *   bin/agentos -> ../lib/node_modules/<name>/bin/agentos.mjs
 *   lib/node_modules/<name>/                    the npm package (scripts/build-npm-package.ts) with its production node_modules
 *   lib/node_modules/<name>-<platform>/          the platform package (native helpers; agentos setup copies them into .build/)
 * Made by `npm install -g --prefix … <main.tgz> <platform.tgz> --ignore-scripts --omit=dev` — the same install `agentos update`
 * does, on the target platform (dependencies with per-platform optional packages pick that platform's): on the host when the host is
 * that platform, otherwise (--npm-docker auto) in a node:<version>-bookworm container of that architecture. Node itself is not in the
 * bundle: install.sh uses a Node 24.22.1+ it finds or fetches the official tarball (checksum checked).
 * Beside the archive: <archive>.sha256 and SHA256SUMS (every agentos-*.tar.gz in --out).
 */

const run=promisify(execFile);
export const NODE_VERSION='24.22.1';
export const BUNDLE_FORMAT='agentos-bundle/1';
export const bundleDirName=(version:string,platform:PackagePlatform)=>'agentos-'+version+'-'+platform;
export const bundleAssetName=(version:string,platform:PackagePlatform)=>bundleDirName(version,platform)+'.tar.gz';
export interface BundleInfo {format:typeof BUNDLE_FORMAT;name:string;version:string;platform:PackagePlatform;node:string;nodeVersion:string;builtAt:string;sourceHash:string}

export const sha256File=(path:string)=>new Promise<string>((resolvePromise,reject)=>{const hash=createHash('sha256');createReadStream(path).on('error',reject).on('data',chunk=>hash.update(chunk)).on('end',()=>resolvePromise(hash.digest('hex')));});

/** Every symbolic link under `root` must stay inside it and be relative: the bundle is unpacked somewhere else. */
export async function relocationProblems(root:string):Promise<string[]>{
 const problems:string[]=[];
 const walk=async(dir:string)=>{
  for(const name of await readdir(dir)){
   const path=join(dir,name),info=await lstat(path);
   if(info.isSymbolicLink()){
    const target=await readlink(path);
    if(isAbsolute(target))problems.push(relative(root,path)+' → '+target+' (절대 경로)');
    else if(!(resolve(dirname(path),target)+sep).startsWith(root+sep))problems.push(relative(root,path)+' → '+target+' (밖을 가리킴)');
   }else if(info.isDirectory())await walk(path);
  }
 };
 await walk(root);
 return problems;
}

async function du(path:string){const {stdout}=await run('du',['-sk',path],{maxBuffer:1024*1024});return Number(stdout.split(/\s/)[0])*1024;}

/** SHA256SUMS of every agentos-*.tar.gz in `dir` (sorted, `sha256sum` format). */
export async function writeSums(dir:string):Promise<string>{
 const lines:string[]=[];
 for(const name of (await readdir(dir)).filter(name=>/^agentos-.+\.tar\.gz$/.test(name)).sort())lines.push(await sha256File(join(dir,name))+'  '+name);
 await writeFile(join(dir,'SHA256SUMS'),lines.join('\n')+(lines.length?'\n':''));
 return join(dir,'SHA256SUMS');
}

export interface BundleOptions {root?:string;out?:string;version?:string;platform:PackagePlatform;skipWeb?:boolean;nativeDir?:string;npmDocker?:'auto'|'always'|'never';keepWork?:boolean;log?:(line:string)=>void}
export interface BundleResult {asset:string;sha256:string;bytes:number;unpackedBytes:number;nodeModulesBytes:number;info:BundleInfo}

export async function buildReleaseBundle(options:BundleOptions):Promise<BundleResult>{
 const root=options.root??repoRoot,log=options.log??(()=>{}),platform=options.platform;
 const rootPackage=JSON.parse(await readFile(join(root,'package.json'),'utf8')) as {version:string};
 const version=PackageVersion.parse(options.version??rootPackage.version);
 const out=resolve(options.out??join(root,'dist','release')),work=join(out,'.work',platform);
 const npmOut=join(work,'npm'),stage=join(work,'stage'),dirName=bundleDirName(version,platform),prefix=join(stage,dirName);
 await mkdir(out,{recursive:true});
 // 1. The npm packages (main + this platform's helpers) as tarballs.
 const built=await buildNpmPackage({root,out:npmOut,version,platforms:[platform],pack:true,skipWeb:Boolean(options.skipWeb),log,...options.nativeDir?{nativeDirs:{[platform]:resolve(options.nativeDir)}}:{}});
 const name=built.manifest.name;
 if(built.tarballs.length!==2)throw new Error('npm pack 결과가 2개(메인+플랫폼)가 아닙니다: '+built.tarballs.join(', '));
 // 2. npm install -g into the bundle prefix, on the target platform.
 await rm(stage,{recursive:true,force:true});await mkdir(prefix,{recursive:true});
 const scope=name.startsWith('@')?name.split('/')[0]!:null;
 // The main package's optionalDependency on the platform package would be looked up on the public registry: its scope points at an
 // address that refuses at once (like infra/docker/agentos/Containerfile), so a package of that name published by someone else never gets in.
 const npmFlags=['install','--global','--ignore-scripts','--omit=dev','--no-audit','--no-fund','--loglevel=error',...scope?['--'+scope+':registry=http://127.0.0.1:9/','--fetch-retry-mintimeout=1000','--fetch-retry-maxtimeout=3000']:[]];
 const host=hostPackagePlatform(),mode=options.npmDocker??'auto';
 const inDocker=mode==='always'||(mode==='auto'&&host!==platform);
 if(inDocker&&platform==='darwin-arm64')throw new Error('darwin-arm64 번들의 의존성은 Apple Silicon Mac에서 설치해야 합니다 (Docker로는 macOS를 만들 수 없음)');
 if(!inDocker&&host!==platform)throw new Error(platform+' 번들의 의존성은 '+platform+'에서 설치해야 합니다 (지금 '+(host??process.platform+'-'+process.arch)+'; --npm-docker auto)');
 const started=Date.now();
 if(inDocker){
  const arch=platform==='linux-arm64'?'linux/arm64':'linux/amd64';
  log(platform+': docker node:'+NODE_VERSION+'-bookworm ('+arch+') npm install -g …');
  const inside=(path:string)=>'/work/'+relative(work,path).split(sep).join('/');
  // As root in the container; on a Linux host the installed tree would stay root-owned (packing and cleaning it would fail), so
  // the same shell hands it back to the user who runs the build.
  const npmLine=['npm',...npmFlags,'--prefix',inside(prefix),...built.tarballs.map(inside)].map(part=>"'"+part.replaceAll("'","'\\''")+"'").join(' ');
  await run('docker',['run','--rm','--platform',arch,'-v',work+':/work','-e','npm_config_update_notifier=false','-e','HOST_UID='+(process.getuid?.()??0),'-e','HOST_GID='+(process.getgid?.()??0),'node:'+NODE_VERSION+'-bookworm',
   'sh','-c','set -e; '+npmLine+'; chown -R "$HOST_UID:$HOST_GID" /work'],{timeout:3_600_000,maxBuffer:64*1024*1024});
 }else{
  log(platform+': npm install -g (이 기계) …');
  const nodeBin=dirname(process.execPath);
  await run(join(nodeBin,'npm'),[...npmFlags,'--prefix',prefix,...built.tarballs],{timeout:3_600_000,maxBuffer:64*1024*1024,env:{...process.env,PATH:nodeBin+':'+(process.env.PATH??'/usr/bin:/bin'),npm_config_update_notifier:'false'}});
 }
 log(platform+': npm install '+Math.round((Date.now()-started)/1000)+'초');
 // 3. Check what came out: the package (manifest), its loader, the platform package beside it, relocatable links.
 const packageRoot=join(prefix,'lib','node_modules',...name.split('/'));
 const verdict=await verifyManifest(packageRoot);
 if(!verdict.ok||verdict.version!==version)throw new Error('번들 안 패키지의 manifest 검사 실패: '+(verdict.problems.slice(0,5).map(item=>item.path+' ('+item.problem+')').join(', ')||'버전 '+verdict.version));
 for(const needed of [join(packageRoot,'node_modules','tsx','dist','loader.mjs'),join(prefix,'lib','node_modules',...platformPackageName(platform,name).split('/'),'manifest.json')])
  if(!await stat(needed).then(()=>true,()=>false))throw new Error('번들에 없습니다: '+relative(prefix,needed));
 const links=await relocationProblems(prefix);
 if(links.length)throw new Error('번들을 옮길 수 없게 만드는 링크 '+links.length+'개: '+links.slice(0,5).join(', '));
 const info:BundleInfo={format:BUNDLE_FORMAT,name,version,platform,node:built.manifest.node,nodeVersion:NODE_VERSION,builtAt:new Date().toISOString(),sourceHash:built.manifest.sourceHash};
 await writeFile(join(prefix,'bundle.json'),JSON.stringify(info,null,1)+'\n');
 const unpackedBytes=await du(prefix),nodeModulesBytes=await du(join(packageRoot,'node_modules'));
 // 4. The archive (no AppleDouble/xattr entries from macOS: GNU tar would warn about them on Linux).
 const asset=join(out,bundleAssetName(version,platform));
 await rm(asset,{force:true});
 log(platform+': '+bundleAssetName(version,platform)+' 압축 …');
 await run('tar',[...process.platform==='darwin'?['--no-xattrs','--no-mac-metadata']:[],'-czf',asset,'-C',stage,dirName],{timeout:1_800_000,maxBuffer:16*1024*1024,env:{...process.env,COPYFILE_DISABLE:'1'}});
 const sha256=await sha256File(asset),bytes=(await stat(asset)).size;
 await writeFile(asset+'.sha256',sha256+'  '+bundleAssetName(version,platform)+'\n');
 await writeSums(out);
 if(!options.keepWork)await rm(stage,{recursive:true,force:true});
 return {asset,sha256,bytes,unpackedBytes,nodeModulesBytes,info};
}

const mb=(bytes:number)=>(bytes/1048576).toFixed(1)+' MB';
async function main(argv=process.argv.slice(2)){
 const {values}=parseArgs({args:argv,strict:true,options:{root:{type:'string'},version:{type:'string'},platform:{type:'string'},out:{type:'string'},'skip-web':{type:'boolean'},'native-dir':{type:'string'},'npm-docker':{type:'string'},'keep-work':{type:'boolean'},help:{type:'boolean'}}});
 if(values.help){console.log('tsx scripts/build-release-bundle.ts [--version X] [--platform '+packagePlatforms.join('|')+'] [--out dist/release] [--skip-web] [--native-dir DIR] [--npm-docker auto|always|never] [--keep-work]');return;}
 const platform=(values.platform??hostPackagePlatform()??'') as PackagePlatform;
 if(!(packagePlatforms as readonly string[]).includes(platform))throw new Error('--platform 은 '+packagePlatforms.join(', ')+' 중 하나입니다');
 const npmDocker=(values['npm-docker']??'auto') as 'auto'|'always'|'never';
 if(!['auto','always','never'].includes(npmDocker))throw new Error('--npm-docker 는 auto, always, never 중 하나입니다');
 const started=Date.now();
 const result=await buildReleaseBundle({...values.root?{root:resolve(values.root)+'/'}:{},...values.version?{version:values.version}:{},...values.out?{out:values.out}:{},platform,skipWeb:Boolean(values['skip-web']),
  ...values['native-dir']?{nativeDir:values['native-dir']}:{},npmDocker,keepWork:Boolean(values['keep-work']),log:line=>console.error(line)});
 console.log(JSON.stringify({asset:result.asset,name:result.info.name,version:result.info.version,platform:result.info.platform,sha256:result.sha256,size:mb(result.bytes),unpacked:mb(result.unpackedBytes),nodeModules:mb(result.nodeModulesBytes),seconds:Math.round((Date.now()-started)/1000)},null,2));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(error=>{console.error(error instanceof Error?error.message:String(error));process.exitCode=1;});
