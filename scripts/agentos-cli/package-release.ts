import {createHash} from 'node:crypto';
import {chmod,copyFile,lstat,mkdir,open,readFile,readdir,realpath,rename,rm,stat,symlink,unlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,relative,sep} from 'node:path';
import {z} from 'zod';
import {PackageManifest,PlatformManifest,UpdateSettings,UpdateState,hostPackagePlatform,nativeBinaries,platformPackageName,updateSettingsFile,type PackagePlatform} from '@agent-os/contracts/npm-package';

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
  const hash=sha256(bytes);
  if(manifest&&manifest.files['bin/'+binary.file]!==hash){report.problems.push(binary.file+': 플랫폼 패키지 manifest와 해시가 다릅니다 (복사하지 않음)');continue;}
  const target=join(root,binary.target);
  if(await readFile(target).then(current=>sha256(current)===hash,()=>false)){report.unchanged.push(binary.file);continue;}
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
/** Keeps the newest `keep` releases (by install order) and always current/previous; removes the rest and stale staging folders. */
export async function pruneReleases(home:string,name:string,options:{keep?:number;protect?:readonly (string|null|undefined)[];order?:readonly string[]}={}):Promise<string[]>{
 const keep=options.keep??3,protect=new Set(options.protect?.filter((value):value is string=>Boolean(value)));
 const all=await listReleases(home,name);
 const order=[...(options.order??[]).filter(version=>all.includes(version)),...all.filter(version=>!(options.order??[]).includes(version))];
 const kept=new Set([...protect,...order.slice(0,keep)]);
 const removed:string[]=[];
 for(const version of all)if(!kept.has(version)){await rm(releasePrefix(home,version),{recursive:true,force:true});removed.push(version);}
 for(const entry of await readdir(releasesDir(home)).catch(()=>[] as string[]))if(entry.includes('.staging-')){
  const pid=Number(/\.staging-(\d+)/.exec(entry)?.[1]);
  if(!pid||!alive(pid))await rm(join(releasesDir(home),entry),{recursive:true,force:true});
 }
 return removed;
}
const alive=(pid:number)=>{try{process.kill(pid,0);return true;}catch(error){return (error as NodeJS.ErrnoException).code==='EPERM';}};

// ---- state and settings ----
const statePath=(home:string)=>join(updateDir(home),'state.json');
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

/** One `agentos update` at a time per home: <home>/update/update.lock holds the pid; a dead owner's lock is taken over. */
export async function withUpdateLock<T>(home:string,work:()=>Promise<T>):Promise<T>{
 await mkdir(updateDir(home),{recursive:true,mode:0o700});
 const path=join(updateDir(home),'update.lock');
 for(let attempt=0;;attempt++){
  try{const file=await open(path,'wx',0o600);await file.writeFile(String(process.pid));await file.close();break;}
  catch(error){
   if((error as NodeJS.ErrnoException).code!=='EEXIST'||attempt>0)throw new Error('다른 agentos update가 진행 중입니다 ('+path+'). 끝난 뒤 다시 하세요.');
   const owner=Number(await readFile(path,'utf8').catch(()=>''));
   if(owner&&alive(owner))throw new Error('다른 agentos update(pid '+owner+')가 진행 중입니다.');
   await unlink(path).catch(()=>{});
  }
 }
 try{return await work();}finally{await unlink(path).catch(()=>{});}
}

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
