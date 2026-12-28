import {withUpdateLock} from '../rescue-runtime.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {access,chmod,copyFile,lstat,mkdir,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,relative,sep} from 'node:path';
import {z} from 'zod';
import {PackageManifest,PackageVersion,PlatformManifest,UpdateSettings,UpdateState,hostPackagePlatform,nativeBinaries,platformPackageName,updateDefaults,updateSettingsFile,type PackagePlatform} from '@agent-os/contracts/npm-package';

import {handoverFile,routerProcessFile} from '../supervisor-handover.ts';
import {GenerationsFile,generationsFileName} from '../control-generations.ts';
import {ownReleasePath,pidAlive,releaseProcessUse,runningReleasePrefixes,runtimePaths,type ReleaseUse} from './process-paths.ts';

/*
 * Releases of an npm-installed AgentOS (docs/install.md):
 *   <home>/releases/<version>/                 an npm global prefix (npm install -g --prefix …), one per version
 *   <home>/releases/<version>/lib/node_modules/<name>/   the package root: manifest.json, bin/agentos.mjs, sources, node_modules
 *   <home>/current -> releases/<version>/lib/node_modules/<name>   what the services and the agentos command run
 *   <home>/update/state.json                   current/previous version, channel, last check and result (agentos update status)
 * Everything here works on files only; stopping and starting services is update.ts's job.
 */

const sha256=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const exists=(path:string)=>lstat(path).then(()=>true,()=>false);

export const releasesDir=(home:string)=>join(home,'releases');
export const currentLink=(home:string)=>join(home,'current');
export const updateDir=(home:string)=>join(home,'update');
export const releasePrefix=(home:string,version:string)=>join(releasesDir(home),version);
export const releaseRoot=(home:string,version:string,name:string)=>join(releasePrefix(home,version),'lib','node_modules',...name.split('/'));

export async function readPackageInfo(root:string):Promise<{name:string;version:string}>{
 const value=z.object({name:z.string(),version:z.string()}).loose().parse(JSON.parse(await readFile(join(root,'package.json'),'utf8')));
 return {name:value.name,version:value.version};
}
export async function readManifest(root:string):Promise<PackageManifest>{return PackageManifest.parse(JSON.parse(await readFile(join(root,'manifest.json'),'utf8')));}

export interface ManifestVerdict {ok:boolean;name:string|null;version:string|null;checked:number;problems:{path:string;problem:'missing'|'changed'|'package.json'|'manifest'}[]}
/** Every file the manifest lists has its hash, and package.json is the one the build wrote. */
export async function verifyManifest(root:string):Promise<ManifestVerdict>{
 let manifest:PackageManifest;
 try{manifest=await readManifest(root);}catch{return {ok:false,name:null,version:null,checked:0,problems:[{path:'manifest.json',problem:'manifest'}]};}
 const problems:ManifestVerdict['problems']=[];
 const packageText=await readFile(join(root,'package.json')).catch(()=>null);
 if(!packageText||sha256(packageText)!==manifest.packageJson)problems.push({path:'package.json',problem:'package.json'});
 let checked=0;
 for(const [path,expected] of Object.entries(manifest.files)){
  if(path.startsWith('/')||path.split('/').includes('..')){problems.push({path,problem:'manifest'});continue;}
  const bytes=await readFile(join(root,path)).catch(()=>null);
  checked++;
  if(!bytes)problems.push({path,problem:'missing'});else if(sha256(bytes)!==expected)problems.push({path,problem:'changed'});
 }
 return {ok:problems.length===0,name:manifest.name,version:manifest.version,checked,problems};
}

/**
 * packages/<dir> → node_modules/@agent-os/<dir> (what pnpm's workspace links are in a checkout) and vendor/<dir> → node_modules/<its
 * name> (the vendored OpenShell SDK). Relative links, made by the installer — npm never manages them. Idempotent.
 */
export async function linkWorkspace(root:string):Promise<string[]>{
 const linked:string[]=[];
 const entries:[string,string][]=[];
 for(const group of ['packages','vendor'])for(const dir of await readdir(join(root,group)).catch(()=>[] as string[]))entries.push([group,dir]);
 for(const [group,dir] of entries){
  const name=await readFile(join(root,group,dir,'package.json'),'utf8').then(text=>(JSON.parse(text) as {name?:unknown}).name,()=>undefined);
  if(typeof name!=='string'||!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/.test(name)||(group==='packages'&&!name.startsWith('@agent-os/')))continue;
  const link=join(root,'node_modules',...name.split('/')),target=join(root,group,dir);
  const info=await lstat(link).catch(()=>undefined);
  if(info?.isSymbolicLink()&&await realpath(link).catch(()=>null)===await realpath(target))continue;
  if(info)await rm(link,{recursive:true,force:true});
  await mkdir(dirname(link),{recursive:true});
  await symlink(relative(dirname(link),target),link);
  linked.push(name);
 }
 return linked;
}

/** Where the platform package of this machine is: inside the package (npm's optional dependency) or next to it (a separate global install). AGENTOS_NATIVE_DIR (a folder of binaries) wins. */
export async function findPlatformPackage(root:string,name:string,platform:PackagePlatform|null=hostPackagePlatform(),env:NodeJS.ProcessEnv=process.env):Promise<{dir:string;kind:'override'|'package'}|null>{
 if(env.AGENTOS_NATIVE_DIR)return {dir:env.AGENTOS_NATIVE_DIR,kind:'override'};
 if(!platform)return null;
 const packageName=platformPackageName(platform,name);
 for(const candidate of [join(root,'node_modules',...packageName.split('/')),join(dirname(root),basename(packageName)),join(dirname(dirname(root)),...packageName.split('/'))])
  if(await exists(join(candidate,'package.json')))return {dir:candidate,kind:'package'};
 return null;
}

export interface NativeReport {platform:PackagePlatform|null;source:string|null;installed:string[];unchanged:string[];missing:{file:string;required:boolean;purpose:string}[];problems:string[]}
/**
 * Copies the native helpers of the platform package into the places the runtime looks (<root>/.build/…), owner-only 0700 like
 * the developer build scripts. A helper whose hash differs from the platform package's manifest is refused. No install script:
 * `agentos setup` and `agentos update` call this.
 */
export async function materializeNatives(root:string,name:string,options:{platform?:PackagePlatform|null;env?:NodeJS.ProcessEnv}={}):Promise<NativeReport>{
 const platform=options.platform===undefined?hostPackagePlatform():options.platform;
 const report:NativeReport={platform,source:null,installed:[],unchanged:[],missing:[],problems:[]};
 if(!platform){report.problems.push(process.platform+'-'+process.arch+'용 네이티브 도우미 패키지는 없습니다');return report;}
 const found=await findPlatformPackage(root,name,platform,options.env??process.env);
 let manifest:PlatformManifest|null=null;
 if(found?.kind==='package'){
  try{manifest=PlatformManifest.parse(JSON.parse(await readFile(join(found.dir,'manifest.json'),'utf8')));}
  catch{report.problems.push('플랫폼 패키지 manifest.json을 읽지 못했습니다: '+found.dir);}
 }
 report.source=found?.dir??null;
 for(const binary of nativeBinaries[platform]){
  const from=found?(found.kind==='package'?join(found.dir,'bin',binary.file):join(found.dir,binary.file)):null;
  const bytes=from?await readFile(from).catch(()=>null):null;
  if(!bytes){report.missing.push({file:binary.file,required:binary.required,purpose:binary.purpose});continue;}
  // A platform package must be authenticated by its manifest before copying an executable.
  if(found?.kind==='package'&&!manifest)continue;
  const hash=sha256(bytes);
  if(manifest&&manifest.files['bin/'+binary.file]!==hash){report.problems.push(binary.file+': 플랫폼 패키지 manifest와 해시가 다릅니다 (복사하지 않음)');continue;}
  const target=join(root,binary.target);
  if(await access(target,constants.X_OK).then(()=>true,()=>false)&&await readFile(target).then(current=>sha256(current)===hash,()=>false)){report.unchanged.push(binary.file);continue;}
  await mkdir(dirname(target),{recursive:true,mode:0o700});
  const temporary=target+'.'+process.pid+'.tmp';
  await copyFile(from!,temporary);await chmod(temporary,0o700);await rename(temporary,target);
  report.installed.push(binary.file);
 }
 return report;
}

/** The release <home>/current points at: its version and real root, or null. */
export async function readCurrent(home:string):Promise<{version:string;root:string;name:string}|null>{
 const root=await realpath(currentLink(home)).catch(()=>null);
 if(!root)return null;
 const info=await readPackageInfo(root).catch(()=>null);
 return info?{version:info.version,root,name:info.name}:null;
}
/** Points <home>/current at the release atomically (a new link renamed over the old one). Returns the previous version. */
export async function switchCurrent(home:string,version:string,name:string):Promise<string|null>{
 const target=releaseRoot(home,version,name);
 if(!await exists(join(target,'manifest.json')))throw new Error('릴리스가 없습니다: '+target);
 const previous=await readCurrent(home);
 const link=currentLink(home),temporary=link+'.'+process.pid+'.tmp';
 await unlink(temporary).catch(()=>{});
 await symlink(relative(home,target),temporary);
 await rename(temporary,link);
 return previous?.version??null;
}
/** Installed release versions (folders with a package root), newest install first by the state list, then by folder time. */
export async function listReleases(home:string,name:string):Promise<string[]>{
 const names=await readdir(releasesDir(home)).catch(()=>[] as string[]);
 const found:{version:string;at:number}[]=[];
 for(const version of names){
  if(version.includes('.staging-')||version.startsWith('.'))continue;
  const root=releaseRoot(home,version,name);
  const info=await stat(join(root,'manifest.json')).catch(()=>null);
  if(info)found.push({version,at:info.mtimeMs});
 }
 return found.sort((a,b)=>b.at-a.at).map(item=>item.version);
}
/** Never use install order (or a legacy `previous`) as evidence that a release ran successfully. */
export function forgetSuccessfulRun(state:UpdateState,version:string):UpdateState{
 return {...state,successfulRuns:state.successfulRuns.filter(item=>item!==version)};
}
export function recordSuccessfulRun(state:UpdateState,version:string):UpdateState{
 return {...state,successfulRuns:[version,...state.successfulRuns.filter(item=>item!==version)].slice(0,20)};
}
export function withCurrentRelease(state:UpdateState,version:string):UpdateState{
 return {...state,current:version,previous:state.successfulRuns.find(item=>item!==version)??null};
}

async function generationRecords(home:string){
 let text:string;
 try{text=await readFile(join(home,'private',generationsFileName),'utf8');}
 catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return [];throw error;}
 const state=GenerationsFile.parse(JSON.parse(text));
 return [...state.active?[state.active]:[],...state.draining];
}
async function generationPaths(home:string,records:Awaited<ReturnType<typeof generationRecords>>){
 const roots=records.map(item=>item.root);
 // Also handle the /var alias on macOS. Only canonicalize roots written as versioned releases, not current.
 const realRoots=await Promise.all(roots.filter(root=>/\/releases\/[^/]+\/lib\/node_modules\//.test(root)).map(root=>realpath(root).catch(()=>root)));
 return runningReleasePrefixes(home,[...roots,...realRoots]);
}
/** Pin persisted generations by their version as well as by the actual release root. */
export async function generationReleaseVersions(home:string):Promise<Set<string>>{
 home=await realpath(home);
 const records=await generationRecords(home);
 return new Set([...records.map(item=>item.version),...[...await generationPaths(home,records)].map(path=>basename(path))]);
}
const ProcessPathRecord=z.object({pid:z.number().int().positive(),entry:z.string(),command:z.string(),executable:z.string(),home:z.string()});
async function serviceReleasePins(home:string):Promise<Set<string>|null>{
 const prefixes=new Set<string>();
 let routerAlive=false;
 for(const file of ['supervisor-process.json','control-process.json','host-bridge-process.json',routerProcessFile]){
  const path=join(home,'private',file);
  const raw=await readFile(path,'utf8').catch((error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
  if(raw===null)continue;
  const record=ProcessPathRecord.parse(JSON.parse(raw));
  if(!pidAlive(record.pid))continue;
  if(record.home!==home&&await realpath(record.home).catch(()=>null)!==home)return null;
  if(file===routerProcessFile)routerAlive=true;
  const explicit=runningReleasePrefixes(home,[record.entry,record.executable],record.command);
  if(record.home!==home)for(const prefix of runningReleasePrefixes(record.home,[record.entry,record.executable],record.command))prefixes.add(join(home,'releases',basename(prefix)));
  const logical=join(record.home,'current')+sep;
  // In particular, old TypeScript supervisors can have only `current` in argv, and no open JS file. Their cwd is usually
  // the real package directory, not the cwd as spelled at spawn. Native executables have a kernel-backed executable path.
  if(record.entry.startsWith(logical)||record.executable.startsWith(logical)||record.command.includes(logical)){
   const observed=await runtimePaths(record.pid).catch(()=>[]);
   const physical=await Promise.all(observed.map(path=>realpath(path).catch(()=>path)));
   const actual=runningReleasePrefixes(home,[...observed,...physical]);
   if(!actual.size&&pidAlive(record.pid))return null;
   for(const prefix of actual)prefixes.add(prefix);
  }
  for(const prefix of explicit)prefixes.add(prefix);
 }
 if(routerAlive){
  const transition=await readFile(join(home,'private',handoverFile),'utf8').then(text=>z.object({state:z.string(),from:z.string()}).parse(JSON.parse(text)),(error:NodeJS.ErrnoException)=>{if(error.code==='ENOENT')return null;throw error;});
  if(transition&&(transition.state==='replacing'||transition.state==='failed'))for(const prefix of runningReleasePrefixes(home,[transition.from]))prefixes.add(prefix);
 }
 return prefixes;
}
const ownedFolder=async(path:string)=>lstat(path).then(info=>info.isDirectory()&&!info.isSymbolicLink(),()=>false);

/** Only our own download filenames, in our cache. Keep at most one verified pending download. Caller holds the update lock. */
export async function pruneReleaseDownloads(home:string,name:string,downloaded:UpdateState['downloaded']){
 const dir=join(updateDir(home),'cache');
 if(!await ownedFolder(updateDir(home))||!await ownedFolder(dir))return;
 const prefix=name.replace(/^@/,'').replace('/','-')+'-';
 for(const entry of await readdir(dir,{withFileTypes:true})){
  if(!entry.isFile()&&!entry.isSymbolicLink())continue;
  const part=/^(.*)\.(\d+)\.part$/.exec(entry.name),archive=part?.[1]??entry.name;
  const bundle=/^agentos-(.+)-(?:darwin-arm64|linux-arm64|linux-x64)\.tar\.gz$/.exec(archive);
  const version=bundle?.[1]??(archive.startsWith(prefix)&&archive.endsWith('.tgz')?archive.slice(prefix.length,-4):'');
  if(!PackageVersion.safeParse(version).success||part&&alive(Number(part[2])))continue;
  const path=join(dir,entry.name);
  if(!part&&downloaded?.tarball===path&&downloaded?.version===version)continue;
  await unlink(path).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
 }
}

export interface ReleasePlanItem {version:string;path:string;reason:string|null;staging:boolean}
interface ReleasePlanOpts {keep?:number;protect?:readonly string[];use?:ReleaseUse;readUse?:()=>Promise<ReleaseUse>}
/** Reinstall must not overwrite a live prefix, even if it is not a rollback candidate. Fail closed on unknown process use. */
export async function installedReleaseInUse(home:string,version:string,readUse=releaseProcessUse):Promise<boolean>{
 home=await realpath(home);
 if(!safeVersion(version))return true;
 const path=releasePrefix(home,version);
 try{await lstat(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error;}
 if(ownReleasePath().startsWith(path+sep))return true;
 const [services,generations]=await Promise.all([serviceReleasePins(home).catch(()=>null),generationReleaseVersions(home).catch(()=>null)]);
 if(!services||services.has(path)||!generations||generations.has(version))return true;
 const use=await readUse().catch(()=>null);
 return !use||use(path);
}
/** Current and successful predecessors consume slots; other live processes and generations are extra pins. */
export async function releaseRetentionPlan(home:string,options:ReleasePlanOpts={}):Promise<ReleasePlanItem[]>{
 home=await realpath(home);
 const dir=releasesDir(home),current=await readCurrent(home);
 if(!current||!PackageVersion.safeParse(current.version).success||await realpath(dir).catch(()=>null)!==dir||
   current.root!==releaseRoot(home,current.version,current.name))return [];
 // Unreadable state is not evidence an installed release can be removed.
 const state=await readStateStrict(home),owner=await readUpdateSettingsStrict(home);
 const keep=options.keep??owner.keepReleases??state.retentionKeep??updateDefaults.keepReleases;
 const rollback=new Set(state.successfulRuns.filter(item=>item!==current.version).slice(0,keep-1));
 const [generations,services]=await Promise.all([generationRecords(home).catch(()=>null),serviceReleasePins(home).catch(()=>null)]);
 const actualGenerationPaths=await generationPaths(home,generations??[]);
 let use:ReleaseUse|null|undefined=options.use;
 const output:ReleasePlanItem[]=[];
 for(const entry of await readdir(dir,{withFileTypes:true})){
  const version=entry.name,path=join(dir,version),stage=/^(.+)\.staging-(\d+)$/.exec(version);
  if(!PackageVersion.safeParse(stage?.[1]??version).success||!entry.isDirectory())continue;
  const info=await lstat(path).catch(()=>null);
  if(!info?.isDirectory()||info.uid!==process.getuid?.()||await realpath(path).catch(()=>null)!==path)continue;
  let reason=version===current.version?'현재 릴리스':rollback.has(version)?'이전 성공 릴리스 · 롤백용':options.protect?.includes(version)?'업데이트에서 사용 중':
   !generations?'Control 세대를 확인할 수 없습니다.':generations.some(item=>item.version===version)||actualGenerationPaths.has(path)?'실행 중인 Control 세대':
   !services?'서비스의 실제 실행 경로를 확인할 수 없습니다.':services.has(path)?'실행 중인 서비스가 사용 중':
   stage&&alive(Number(stage[2]))||ownReleasePath().startsWith(path+sep)?'실행 중인 프로세스가 사용 중':null;
  if(!reason){
   if(use===undefined)use=await (options.readUse??releaseProcessUse)().catch(()=>null);
   if(!use||use(path))reason=use?'실행 중인 프로세스가 사용 중':'실행 중인 프로세스를 확인할 수 없습니다.';
  }
  output.push({version,path,reason,staging:!!stage});
 }
 return output;
}

/** Caller holds the update lock. The storage cleaner uses the same planner with its preview and history guards. */
export async function pruneReleases(home:string,options:ReleasePlanOpts={}):Promise<string[]>{
 const removed:string[]=[];
 // Enumerate paths without a system scan; each potential removal gets a fresh process check.
 for(const item of await releaseRetentionPlan(home,{...options,use:()=>false})){
  if(item.reason)continue;
  const first=await lstat(item.path).catch(()=>null);
  const fresh=(await releaseRetentionPlan(home,options)).find(row=>row.path===item.path);
  const now=await lstat(item.path).catch(()=>null);
  if(!fresh||fresh.reason||!first||!now?.isDirectory()||first.dev!==now.dev||first.ino!==now.ino||first.ctimeMs!==now.ctimeMs)continue;
  await rm(item.path,{recursive:true,force:true});if(!item.staging)removed.push(item.version);
 }
 const current=await readCurrent(home);if(current)await pruneReleaseDownloads(home,current.name,(await readStateStrict(home)).downloaded);
 return removed;
}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};

// ---- state and settings ----
const statePath=(home:string)=>join(updateDir(home),'state.json');
async function readJsonOrEmpty(file:string){
 try{return JSON.parse(await readFile(file,'utf8'));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {};throw error;}
}
const readStateStrict=async(home:string)=>UpdateState.parse(await readJsonOrEmpty(statePath(home)));
const readUpdateSettingsStrict=async(home:string)=>UpdateSettings.parse(await readJsonOrEmpty(join(home,'private',updateSettingsFile)));
export async function readState(home:string):Promise<UpdateState>{
 try{return UpdateState.parse(JSON.parse(await readFile(statePath(home),'utf8')));}catch{return UpdateState.parse({});}
}
export async function writeState(home:string,state:UpdateState){
 await mkdir(updateDir(home),{recursive:true,mode:0o700});
 const temporary=statePath(home)+'.'+process.pid+'.tmp';
 await writeFile(temporary,JSON.stringify(state,null,1)+'\n',{mode:0o600});await rename(temporary,statePath(home));
}
export async function updateState(home:string,change:(state:UpdateState)=>UpdateState|Promise<UpdateState>){const next=await change(await readState(home));await writeState(home,next);return next;}
/** The owner's `update.channel` / `update.auto` (private/package-update-settings.json, written by Control's settings). */
export async function readUpdateSettings(home:string):Promise<UpdateSettings>{
 try{return UpdateSettings.parse(JSON.parse(await readFile(join(home,'private',updateSettingsFile),'utf8')));}catch{return UpdateSettings.parse({});}
}
export async function writeUpdateSettings(home:string,change:Partial<UpdateSettings>){
 const next=UpdateSettings.parse({...await readUpdateSettings(home),...change});
 await mkdir(join(home,'private'),{recursive:true,mode:0o700});
 const path=join(home,'private',updateSettingsFile),temporary=path+'.'+process.pid+'.tmp';
 await writeFile(temporary,JSON.stringify(next),{mode:0o600});await rename(temporary,path);
 return next;
}

/** Called by the supervisor only after this exact current release is ready. Retry on the next tick if an update owns the lock. */
export async function reconcileReadyRelease(home:string,readyRoot:string,options:Pick<ReleasePlanOpts,'readUse'>={}):Promise<boolean>{
 return await withUpdateLock(home,async()=>{
  const current=await readCurrent(home);
  if(!current||current.root!==readyRoot||!PackageVersion.safeParse(current.version).success||
   current.root!==await realpath(releaseRoot(home,current.version,current.name)).catch(()=>null))return false;
  const state=await readState(home);
  if(state.successfulRuns[0]!==current.version||state.current!==current.version){
   await updateState(home,value=>({...withCurrentRelease(recordSuccessfulRun(value,current.version),current.version),
    last:value.last?.outcome==='checked'&&value.last.to===current.version?{...value.last,at:new Date().toISOString(),outcome:'succeeded'}:value.last}));
  }
  await pruneReleases(home,options);
  return true;
 });
}

export {withUpdateLock};

/** Doctor lines for an npm install (scripts/agentos-cli/doctor.ts adds them under "설치"). */
export interface PackageCheck {id:string;title:string;state:'ok'|'warn'|'error'|'info';detail:string}
export async function packageDoctorChecks(options:{home:string;root:string;installMethod:'source'|'npm'}):Promise<PackageCheck[]>{
 const {home,root}=options,checks:PackageCheck[]=[];
 if(options.installMethod==='source'){
  checks.push({id:'package:install',title:'설치 방식',state:'info',detail:'소스 설치 ('+root+'). 업데이트: agentos_upgrade / 릴리스 태그. npm 패키지로 옮기기: agentos migrate-to-package --dry-run'});
  return checks;
 }
 const verdict=await verifyManifest(root);
 checks.push({id:'package:manifest',title:'패키지 무결성 (manifest.json)',state:verdict.ok?'ok':'error',
  detail:verdict.ok?(verdict.name+'@'+verdict.version+' · 파일 '+verdict.checked+'개 해시 일치'):('불일치 '+verdict.problems.length+'개: '+verdict.problems.slice(0,5).map(item=>item.path+' ('+item.problem+')').join(', ')+' — agentos update --version '+(verdict.version??'<버전>')+' 로 다시 설치하세요')});
 const current=await readCurrent(home);
 const realRoot=await realpath(root).catch(()=>root);
 checks.push({id:'package:current',title:'활성 릴리스 (current)',state:!current?'warn':current.root===realRoot?'ok':'warn',
  detail:!current?currentLink(home)+' 링크가 없습니다 — agentos setup 을 실행하세요':current.root===realRoot?current.version+' → '+current.root:'이 명령은 '+realRoot+' 에서 실행 중이지만 current는 '+current.version+' ('+current.root+')'});
 const name=verdict.name??(await readPackageInfo(root).catch(()=>({name:''}))).name;
 const platform=hostPackagePlatform();
 if(platform){
  const absent:string[]=[],required:string[]=[];
  for(const binary of nativeBinaries[platform]){
   const info=await lstat(join(root,binary.target)).catch(()=>null);
   if(!info?.isFile()){absent.push(binary.file);if(binary.required)required.push(binary.file);}
  }
  const source=await findPlatformPackage(root,name,platform);
  checks.push({id:'package:native',title:'네이티브 도우미 ('+platform+')',state:required.length?'error':absent.length?'warn':'ok',
   detail:!absent.length?'모두 설치됨 ('+nativeBinaries[platform].length+'개)':'없음: '+absent.join(', ')+(source?' — agentos setup 을 다시 실행하면 '+source.dir+' 에서 복사합니다':' — 플랫폼 패키지 '+platformPackageName(platform,name)+'가 설치되지 않았습니다 (npm이 optional 의존성을 건너뜀). npm i -g '+platformPackageName(platform,name)+' 후 agentos setup')});
 }else checks.push({id:'package:native',title:'네이티브 도우미',state:'warn',detail:process.platform+'-'+process.arch+'용 플랫폼 패키지가 없습니다 (darwin-arm64, linux-arm64, linux-x64만 제공)'});
 const state=await readState(home);
 if(state.last)checks.push({id:'package:last-update',title:'마지막 업데이트',state:state.last.outcome==='rolled_back'||state.last.outcome==='failed'?'warn':'ok',
  detail:state.last.at.slice(0,16).replace('T',' ')+' '+(state.last.from??'?')+' → '+(state.last.to??'?')+' '+state.last.outcome+(state.last.error?': '+state.last.error.slice(0,200):'')});
 return checks;
}
/** Folder names may hold anything npm allows in a version; refuse what could escape <home>/releases. */
export const safeVersion=(version:string)=>/^[0-9A-Za-z.+-]{1,80}$/.test(version)&&!version.startsWith('.')&&!version.includes(sep);
