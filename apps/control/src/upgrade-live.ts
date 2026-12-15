import {createHash,randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,readdir,readFile,readlink,realpath,rename,rm,symlink,unlink,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {z} from 'zod';
import type {UpgradeFile,UpgradeReload,UpgradeReloadMode} from '@agent-os/contracts/upgrade';
import {readJournal,recheckLive,restoreUpgrade,scanTree,verifyStage,writeUpgrade,type UpgradeOutcome,type UpgradeProgress} from './upgrade-core.ts';

/**
 * Live upgrades: the changes that do not need Control (or anything else) to restart, applied while everything keeps running.
 *
 * Nothing on the live tree changes until the new tree has passed the same checks as a full upgrade: a private "shadow" copy (the
 * live sources with the staged files laid over it, dependencies linked, not copied) is type-checked and, for the web app, built.
 * Then the files are written with the same journal and rollback copies as the full path, and for the web app the served bundle is
 * switched with one atomic rename of a symbolic link. Any failure after that puts the previous files and the previous bundle back —
 * never a fall back to the full restart path — and a failure before it changes nothing at all.
 *
 * Web bundles live in apps/web/.web-builds/<name>; apps/web/dist (the path Control serves, see main.ts) becomes a link to one of
 * them. The first live web upgrade turns the existing dist folder into the build `initial-<time>`.
 */
export interface LiveUpgradeRuntime {
 /** The tree at `root` must type-check (the whole project, like the full path's verify). */
 verify(root:string):Promise<void>;
 /** Builds the web app of the tree at `root` into `outDir` (absolute; created or emptied). */
 buildWeb(root:string,outDir:string):Promise<void>;
 /** The running Control answers and is ready. */
 health():Promise<void>;
 /** The running Control serves this bundle: `/` is byte for byte the built index.html and its entry script arrives as a script. */
 probeWeb(expected:{indexSha256:string;entry:string|null}):Promise<void>;
 /** Tells open pages (best effort: a failure is reported but changes nothing). */
 notify(event:{upgradeId:string;mode:UpgradeReloadMode;kind:'applied'|'reverted'}):Promise<void>;
}

const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const exists=async(path:string)=>(await lstat(path).catch(()=>undefined))!==undefined;
const describe=(error:unknown)=>(error instanceof Error?error.message:'알 수 없는 오류').slice(0,1500);
const codeFile=/\.(?:[cm]?[jt]sx?)$/;

// ---- Web bundles: build folders, their manifests and the link Control serves ----
export const webPaths=(live:string)=>({web:join(live,'apps/web'),dist:join(live,'apps/web/dist'),builds:join(live,'apps/web/.web-builds')});
const manifestName='.agentos-build.json';
const BuildManifest=z.object({format:z.literal('agent-os.web-build.v1'),name:z.string(),createdAt:z.string(),
 /** Every file this build produced, with its SHA-256. */
 own:z.record(z.string(),z.string()),
 /** Assets copied in from the build before it, so pages still running that build can load their remaining chunks. */
 inherited:z.array(z.string())}).strict();
export type BuildManifest=z.infer<typeof BuildManifest>;
const buildName=(upgradeId:string)=>new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z')+'-'+upgradeId.slice(0,8);
const BUILD_NAME=/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
/** How many build folders are kept (the served one and the one before it are always kept). */
export const keptBuilds=3;

async function hashTree(root:string,prefix='',into:Record<string,string>={}):Promise<Record<string,string>>{
 for(const entry of await readdir(join(root,prefix),{withFileTypes:true})){
  const path=prefix?prefix+'/'+entry.name:entry.name;
  if(path===manifestName)continue;
  if(entry.isDirectory())await hashTree(root,path,into);
  else if(entry.isFile())into[path]=hash(await readFile(join(root,path)));
 }
 return into;
}
export async function readBuildManifest(folder:string):Promise<BuildManifest|null>{try{return BuildManifest.parse(JSON.parse(await readFile(join(folder,manifestName),'utf8')));}catch{return null;}}
const writeBuildManifest=(folder:string,manifest:BuildManifest)=>writeFile(join(folder,manifestName),JSON.stringify(manifest),{mode:0o644});
/** The module entry script of a built index.html (`/assets/index-<hash>.js`), or null. */
export function entryScript(html:string):string|null{
 for(const match of html.matchAll(/<script\b[^>]*>/gi)){
  const tag=match[0];
  if(!/\btype\s*=\s*["']?module\b/i.test(tag))continue;
  const src=/\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
  if(src?.startsWith('/'))return src;
 }
 return null;
}
/** Records what a fresh build contains. A build without index.html is not a build. */
export async function sealBuild(folder:string,name:string):Promise<BuildManifest>{
 const own=await hashTree(folder);
 if(!own['index.html'])throw new Error('웹 빌드 결과에 index.html이 없습니다.');
 const entry=entryScript(await readFile(join(folder,'index.html'),'utf8'));
 if(entry&&!own[entry.slice(1)])throw new Error('웹 빌드의 index.html이 가리키는 '+entry+' 파일이 없습니다.');
 const manifest:BuildManifest={format:'agent-os.web-build.v1',name,createdAt:new Date().toISOString(),own,inherited:[]};
 await writeBuildManifest(folder,manifest);
 return manifest;
}
/** Every file of the build still has the content it was built with. */
export async function verifyBuild(folder:string):Promise<BuildManifest|null>{
 const manifest=await readBuildManifest(folder);
 if(!manifest)return null;
 for(const [path,sha] of Object.entries(manifest.own))if(hash(await readFile(join(folder,path)).catch(()=>Buffer.from('\0missing')))!==sha)return null;
 return manifest;
}

/** What Control serves now: the build the link points at, the original folder (before any live upgrade), or nothing. */
export async function servedBuild(live:string):Promise<{kind:'link';name:string}|{kind:'folder'}|{kind:'missing'}>{
 const {dist}=webPaths(live),info=await lstat(dist).catch(()=>undefined);
 if(!info)return {kind:'missing'};
 if(info.isSymbolicLink()){
  const target=await readlink(dist),name=/^\.web-builds\/([^/]+)$/.exec(target)?.[1];
  if(!name||!BUILD_NAME.test(name))throw new Error('apps/web/dist 링크가 알 수 없는 곳을 가리킵니다: '+target);
  return {kind:'link',name};
 }
 if(info.isDirectory())return {kind:'folder'};
 throw new Error('apps/web/dist가 폴더도 링크도 아닙니다.');
}
/** Points apps/web/dist at a build in one rename: a request sees the old or the new bundle, never neither. */
async function pointAt(live:string,name:string|null){
 const {web,dist}=webPaths(live);
 if(name===null){await unlink(dist).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});return;}
 const temporary=join(web,'.dist-'+randomUUID()+'.link');
 await symlink('.web-builds/'+name,temporary);
 try{await rename(temporary,dist);}catch(error){await unlink(temporary).catch(()=>undefined);throw error;}
}
export interface WebSwap {previous:string|null;current:string;converted:boolean}
/**
 * Serves build `name`. Assets the previous build produced are copied in first (one generation), so a page that is still running the
 * previous bundle can lazily load its chunks. The original dist folder becomes the build `initial-<time>` the first time; only that
 * one-time conversion takes two renames.
 */
export async function swapWebBuild(live:string,name:string):Promise<WebSwap>{
 const {dist,builds}=webPaths(live),folder=join(builds,name),served=await servedBuild(live);
 const manifest=await readBuildManifest(folder);
 if(!manifest)throw new Error('새 웹 빌드의 기록이 없습니다: '+name);
 let previous:string|null=null,previousFolder:string|null=null;
 if(served.kind==='link'){previous=served.name;previousFolder=join(builds,previous);}
 else if(served.kind==='folder')previousFolder=dist;
 // Older pages keep working: the previous build's own assets come along unless the new build has a file of the same name.
 if(previousFolder){
  const before=await readBuildManifest(previousFolder),own=before?Object.keys(before.own):Object.keys(await hashTree(previousFolder));
  for(const path of own){
   if(!path.startsWith('assets/')||manifest.own[path]||await exists(join(folder,path)))continue;
   await mkdir(dirname(join(folder,path)),{recursive:true});
   await copyFile(join(previousFolder,path),join(folder,path),constants.COPYFILE_FICLONE);
   manifest.inherited.push(path);
  }
  await writeBuildManifest(folder,manifest);
 }
 let converted=false;
 if(served.kind==='folder'){
  previous='initial-'+new Date().toISOString().replace(/[-:]/g,'').replace(/\.\d+Z$/,'Z');
  await mkdir(builds,{recursive:true});
  if(!await readBuildManifest(dist))await writeBuildManifest(dist,{format:'agent-os.web-build.v1',name:previous,createdAt:new Date().toISOString(),own:await hashTree(dist),inherited:[]});
  await rename(dist,join(builds,previous));converted=true;
 }
 try{await pointAt(live,name);}
 catch(error){if(converted&&previous)await rename(join(builds,previous),dist).catch(()=>undefined);throw error;}
 return {previous,current:name,converted};
}
/** Serves the build that was served before `swap` (or nothing, when there was none). Safe to repeat. */
export async function undoWebSwap(live:string,swap:WebSwap){await pointAt(live,swap.previous);}
/** Drops build folders nobody needs: keeps the served one, `keep`, and the newest few. Never fails the upgrade. */
export async function pruneWebBuilds(live:string,keep:readonly (string|null)[]){
 const {builds}=webPaths(live),served=await servedBuild(live).catch(()=>null);
 const names=(await readdir(builds).catch(()=>[] as string[])).filter(name=>BUILD_NAME.test(name)).sort().reverse();
 const protect=new Set([...keep.filter((name):name is string=>!!name),...served?.kind==='link'?[served.name]:[]]);
 let kept=0;
 for(const name of names){
  if(protect.has(name)){kept+=1;continue;}
  if(kept<keptBuilds){kept+=1;continue;}
  await rm(join(builds,name),{recursive:true,force:true}).catch(()=>undefined);
 }
}

// ---- The shadow tree: the upgraded sources, checked before anything live changes ----
/**
 * Mirrors one node_modules folder by links: packages are linked to the live copies (nothing is copied), except workspace links
 * (`@agent-os/x` → ../../packages/x), which are recreated with the same relative target so they lead to the shadow's own packages.
 */
async function mirrorDependencies(live:string,from:string,to:string){
 await mkdir(to,{recursive:true});
 for(const entry of await readdir(from,{withFileTypes:true})){
  const source=join(from,entry.name),target=join(to,entry.name);
  if(entry.isSymbolicLink()){
   const link=await readlink(source);
   if(!isAbsolute(link)){
    const lands=relative(live,resolve(dirname(source),link));
    if(lands&&!lands.startsWith('..')&&!isAbsolute(lands)&&!lands.split(sep).includes('node_modules')){await symlink(link,target);continue;}
   }
   await symlink(await realpath(source).catch(()=>resolve(dirname(source),link)),target);
  }else if(entry.isDirectory()&&entry.name.startsWith('@'))await mirrorDependencies(live,source,target);
  else await symlink(source,target);
 }
}
/** Builds `shadow`: the live sources (APFS clones where possible), the staged files over them, and linked dependencies. */
export async function buildShadow(live:string,shadow:string,stage:string,files:readonly UpgradeFile[]){
 await rm(shadow,{recursive:true,force:true});
 await mkdir(shadow,{recursive:true,mode:0o700});
 for(const path of (await scanTree(live)).keys()){
  await mkdir(dirname(join(shadow,path)),{recursive:true});
  await copyFile(join(live,path),join(shadow,path),constants.COPYFILE_FICLONE);
 }
 for(const file of files){
  const to=join(shadow,file.path);
  if(file.op==='delete'){await rm(to,{force:true});continue;}
  await mkdir(dirname(to),{recursive:true});
  await copyFile(join(stage,file.path),to);
 }
 const folders=['node_modules'];
 for(const group of ['apps','packages'])for(const name of await readdir(join(live,group)).catch(()=>[] as string[]))folders.push(group+'/'+name+'/node_modules');
 for(const folder of folders)if(await exists(join(live,folder)))await mirrorDependencies(live,join(live,folder),join(shadow,folder));
}

/** The light backup of a live upgrade: the files about to change, as they are now, with their hashes. Services keep running. */
export async function snapshotSources(live:string,dir:string,files:readonly UpgradeFile[]):Promise<string>{
 const target=join(dir,'snapshot'),saved:{path:string;sha256:string}[]=[];
 for(const file of files){
  if(file.op==='create')continue;
  const bytes=await readFile(join(live,file.path));
  if(hash(bytes)!==file.before_sha256)throw new Error('스냅샷을 만드는 중에 파일이 바뀌었습니다: '+file.path);
  await mkdir(dirname(join(target,file.path)),{recursive:true});
  await writeFile(join(target,file.path),bytes,{mode:0o600});
  saved.push({path:file.path,sha256:file.before_sha256!});
 }
 const served=await servedBuild(live).catch(()=>null);
 await writeFile(join(dir,'snapshot.json'),JSON.stringify({createdAt:new Date().toISOString(),files:saved,web:served}),{mode:0o600});
 return target;
}

// ---- Applying and reverting ----
const WebRecord=z.object({previous:z.string().nullable(),current:z.string(),converted:z.boolean()}).strict();
const webRecordPath=(dir:string)=>join(dir,'web.json');
const readWebRecord=async(dir:string)=>{try{return WebRecord.parse(JSON.parse(await readFile(webRecordPath(dir),'utf8')));}catch{return null;}};
const doneMessages:Record<Exclude<UpgradeReloadMode,'restart'>,string>={
 web:'새 웹 화면으로 바꿨습니다. Control은 다시 시작하지 않았고, 열린 화면은 새로고침하면 새 버전이 됩니다.',
 worker:'프로바이더 워커 코드를 바꿨습니다. Control은 다시 시작하지 않았고, 다음 요청부터 새 코드로 실행됩니다(진행 중이던 요청은 이전 코드로 끝까지 실행).',
 none:'문서·테스트만 바꿨습니다. 실행 중인 서비스에는 영향이 없습니다.',
};

/**
 * recheck → backup (light snapshot) → verify (shadow) → build (web, into a new folder) → apply (+ bundle swap) → health (+ probe),
 * then open pages are told.
 * Up to and including the build nothing live has changed, so a failure there is `failed`. After it, a failure puts the old files
 * and the old bundle back and checks that Control still answers (`rolled_back`), or reports `uncertain` when even that fails.
 */
export async function applyLiveUpgrade(input:{live:string;dir:string;upgradeId:string;files:readonly UpgradeFile[];reload:UpgradeReload;runtime:LiveUpgradeRuntime;progress:UpgradeProgress}):Promise<UpgradeOutcome>{
 const {live,dir,files,reload,runtime,progress}=input,mode=reload.mode;
 if(mode==='restart')throw new Error('전체 재시작이 필요한 업그레이드는 라이브로 적용하지 않습니다.');
 let backup:string|null=null,name:string|null=null,manifest:BuildManifest|null=null;
 // The real path: tsc would otherwise see the shadow's packages twice, once through /var and once through /private/var (macOS).
 const shadow=join(await realpath(dir),'shadow'),{builds}=webPaths(live);
 const step=async<T>(stepName:Parameters<UpgradeProgress>[0],work:()=>Promise<T>,detail=''):Promise<T>=>{
  await progress(stepName,'running',detail);
  try{const value=await work();await progress(stepName,'ok',detail);return value;}
  catch(error){await progress(stepName,'failed',describe(error));throw error;}
 };
 try{
  await step('recheck',async()=>{await recheckLive(live,files);await verifyStage(join(dir,'stage'),files);});
  backup=await step('backup',()=>snapshotSources(live,dir,files),'바뀔 파일만 저장합니다(서비스는 멈추지 않음).');
  if(mode==='web'||files.some(file=>codeFile.test(file.path)))await step('verify',async()=>{await buildShadow(live,shadow,join(dir,'stage'),files);await runtime.verify(shadow);},'바뀐 소스를 별도 사본에서 검사합니다.');
  else await progress('verify','skipped','코드가 바뀌지 않아 검사할 것이 없습니다.');
  if(mode==='web')manifest=await step('build',async()=>{
   name=buildName(input.upgradeId);
   const folder=join(builds,name);
   await mkdir(builds,{recursive:true});await rm(folder,{recursive:true,force:true});
   await runtime.buildWeb(shadow,folder);
   return sealBuild(folder,name);
  },'새 웹 번들을 따로 만듭니다(지금 화면은 그대로).');
 }catch(error){
  await rm(shadow,{recursive:true,force:true}).catch(()=>undefined);
  if(name)await rm(join(builds,name),{recursive:true,force:true}).catch(()=>undefined);
  return {state:'failed',message:describe(error)+' — 아무것도 바꾸지 않았습니다.',backup};
 }
 await rm(shadow,{recursive:true,force:true}).catch(()=>undefined);
 let applied=false as boolean,swap=null as WebSwap|null,failure:unknown;
 try{
  // The step names are those of the full path (the Discord approval cards and older pages know only those): for the web app,
  // 'apply' also switches the served bundle, and 'health' also checks that Control serves exactly the new one.
  await step('apply',async()=>{
   await writeUpgrade(live,dir,files);applied=true;
   if(mode==='web'&&name){swap=await swapWebBuild(live,name);await writeFile(webRecordPath(dir),JSON.stringify(swap),{mode:0o600});}
  },mode==='web'?'파일을 쓰고 제공하는 웹 번들을 새 빌드로 바꿉니다(링크 하나를 원자적으로 교체).':'파일을 씁니다(Control은 계속 실행).');
  await step('health',async()=>{
   await runtime.health();
   if(mode==='web'&&name&&manifest)await runtime.probeWeb({indexSha256:manifest.own['index.html']!,entry:entryScript(await readFile(join(builds,name,'index.html'),'utf8'))});
  },mode==='web'?'Control이 새 index.html과 엔트리 스크립트를 그대로 제공하는지 확인합니다.':'');
 }catch(error){failure=error;}
 if(failure===undefined){
  const told=await runtime.notify({upgradeId:input.upgradeId,mode,kind:'applied'}).then(()=>'',error=>' (열린 화면에 알리지 못했습니다: '+describe(error).slice(0,200)+')');
  if(mode==='web')await pruneWebBuilds(live,[swap?.previous??null,name]).catch(()=>undefined);
  return {state:'succeeded',message:doneMessages[mode]+told,backup};
 }
 try{
  await progress('rollback','running',describe(failure));
  if(swap)await undoWebSwap(live,swap);
  if(applied)await restoreUpgrade(live,dir);
  if(name)await rm(join(builds,name),{recursive:true,force:true}).catch(()=>undefined);
  await runtime.health();
  await progress('rollback','ok','이전 파일과 이전 웹 번들로 되돌렸고 Control은 정상입니다.');
  return {state:'rolled_back',message:'새 버전이 확인을 통과하지 못해 이전 버전으로 되돌렸습니다(재시작 없음): '+describe(failure),backup};
 }catch(error){
  await progress('rollback','failed',describe(error));
  const previous=swap?.previous;
  return {state:'uncertain',message:'되돌리기까지 실패했습니다. 저장해 둔 이전 파일은 '+join(dir,'rollback')+'에 있습니다'+(previous?', 이전 웹 번들은 apps/web/.web-builds/'+previous:'')+': '+describe(error),backup};
 }
}

/**
 * Puts the version before a live upgrade back, live as well: the saved files return, and for the web app the bundle served before
 * it (when it is still intact; otherwise a fresh build of the restored sources) is switched back in.
 */
export async function revertLiveUpgrade(input:{live:string;dir:string;upgradeId:string;mode:Exclude<UpgradeReloadMode,'restart'>;runtime:LiveUpgradeRuntime;progress:UpgradeProgress}):Promise<UpgradeOutcome>{
 const {live,dir,mode,runtime,progress}=input,{builds}=webPaths(live);
 const journal=await readJournal(dir);
 if(journal.phase!=='applied')return {state:'failed',message:'되돌릴 수 있는 업그레이드가 아닙니다('+journal.phase+').',backup:null};
 const record=mode==='web'?await readWebRecord(dir):null;
 try{
  const moved:string[]=[];
  for(const entry of journal.entries){const now=await readFile(join(live,entry.path)).then(hash,()=>null);if(now!==entry.after_sha256)moved.push(entry.path);}
  if(moved.length)throw new Error('업그레이드 뒤에 소스가 다시 바뀌어 자동으로 되돌릴 수 없습니다: '+moved.slice(0,5).join(', '));
  if(mode==='web'){
   if(!record)throw new Error('웹 번들 교체 기록이 없습니다.');
   const served=await servedBuild(live);
   if(served.kind!=='link'||served.name!==record.current)throw new Error('그 뒤에 다른 웹 번들로 바뀌어 자동으로 되돌릴 수 없습니다.');
  }
 }catch(error){await progress('revert','failed',describe(error));return {state:'failed',message:describe(error)+' — 아무것도 바꾸지 않았습니다.',backup:null};}
 let fresh:string|null=null;
 try{
  await progress('revert','running');
  await restoreUpgrade(live,dir);
  if(mode==='web'&&record){
   // The bundle served before, if every file of it is still as built; else the restored sources are built again.
   let target=record.previous&&await verifyBuild(join(builds,record.previous))?record.previous:null;
   if(!target){fresh=buildName(input.upgradeId)+'-revert';await runtime.buildWeb(live,join(builds,fresh));await sealBuild(join(builds,fresh),fresh);target=fresh;}
   await swapWebBuild(live,target);
   const manifest=(await readBuildManifest(join(builds,target)))!;
   await runtime.health();
   await runtime.probeWeb({indexSha256:manifest.own['index.html']!,entry:entryScript(await readFile(join(builds,target,'index.html'),'utf8'))});
  }else await runtime.health();
  await progress('revert','ok','이전 버전으로 되돌렸고 Control은 정상입니다(재시작 없음).');
  const told=await runtime.notify({upgradeId:input.upgradeId,mode,kind:'reverted'}).then(()=>'',error=>' (열린 화면에 알리지 못했습니다: '+describe(error).slice(0,200)+')');
  return {state:'reverted',message:'이전 버전으로 되돌렸습니다(재시작 없음).'+told,backup:null};
 }catch(error){
  await progress('revert','failed',describe(error));
  return {state:'uncertain',message:'되돌리기에 실패했습니다. 저장해 둔 이전 파일은 '+join(dir,'rollback')+'에 있습니다'+(record?.current?', 업그레이드한 웹 번들은 apps/web/.web-builds/'+record.current:'')+': '+describe(error),backup:null};
 }
}
