import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {chmod,copyFile,lstat,mkdir,readdir,readFile,rename,rm,rmdir,unlink,writeFile} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {promisify} from 'node:util';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {canonical,sha256} from '@agent-os/contracts/security';
import {sourceEditablePrefixes,sourceEditableRootFiles,sourceMigrationDirectory,sourcePatchPathProblem} from '@agent-os/contracts/source-dev';
import {UPGRADE_FORMAT,upgradeLimits,type UpgradeFile,type UpgradeStep} from '@agent-os/contracts/upgrade';
import {unifiedDiff} from './source-dev.ts';

const run=promisify(execFile);
const markerFile='.agentos-candidate.json';
/** Files that decide how the install is built. They are compared so that a change to them is refused, never silently skipped. */
const configFiles=['package.json','tsconfig.json','pnpm-lock.yaml','pnpm-workspace.yaml','vitest.config.ts'] as const;
const skippedDirectories=new Set(['node_modules','dist','target','coverage']);
const utf8=new TextDecoder('utf-8',{fatal:true});
const bytesHash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const textOf=(bytes:Buffer)=>{try{const value=utf8.decode(bytes);return value.includes('\u0000')?null:value;}catch{return null;}};
const exists=async(path:string)=>(await lstat(path).catch(()=>undefined))!==undefined;

export interface TreeEntry {sha256:string;mode:number;size:number}
export type Tree=Map<string,TreeEntry>;

async function walk(root:string,relative:string,tree:Tree){
 let names:string[];
 try{names=await readdir(join(root,relative));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
 for(const name of names.sort()){
  // Hidden entries (.git, .DS_Store, an editor's scratch files) and build output are not source.
  if(name.startsWith('.')||skippedDirectories.has(name))continue;
  const path=relative?relative+'/'+name:name,full=join(root,path),info=await lstat(full);
  if(info.isSymbolicLink())continue;
  if(info.isDirectory())await walk(root,path,tree);
  else if(info.isFile())tree.set(path,{sha256:bytesHash(await readFile(full)),mode:info.mode&0o111?0o755:0o644,size:info.size});
 }
}
/** Everything an upgrade may touch or must notice: the editable directories, the documented root files and the build configuration. */
export async function scanTree(root:string):Promise<Tree>{
 const tree:Tree=new Map();
 for(const prefix of sourceEditablePrefixes)await walk(root,prefix.slice(0,-1),tree);
 for(const file of [...sourceEditableRootFiles,...configFiles]){
  const info=await lstat(join(root,file)).catch(()=>undefined);
  if(info?.isFile())tree.set(file,{sha256:bytesHash(await readFile(join(root,file))),mode:info.mode&0o111?0o755:0o644,size:info.size});
 }
 return tree;
}

// ---- The candidate: a private, complete copy the agent develops in ----
const Marker=z.object({format:z.literal(UPGRADE_FORMAT),createdAt:z.iso.datetime(),base:z.record(z.string(),z.string())}).strict();
type Marker=z.infer<typeof Marker>;
export async function readMarker(candidate:string):Promise<Marker>{
 try{return Marker.parse(JSON.parse(await readFile(join(candidate,markerFile),'utf8')));}
 catch{throw new AppError('invalid_input','이 폴더는 prepare로 만든 AgentOS 개발용 복사본이 아닙니다.',409);}
}
const writeMarker=(candidate:string,marker:Marker)=>writeFile(join(candidate,markerFile),JSON.stringify(marker),{mode:0o600});
const baseOf=(tree:Tree)=>Object.fromEntries([...tree].map(([path,entry])=>[path,entry.sha256]));

/** Dependency folders are cloned, not shared, so the candidate's workspace links resolve to the candidate's own packages. */
async function cloneDependencies(live:string,candidate:string){
 const folders=['node_modules'];
 for(const group of ['apps','packages'])for(const name of await readdir(join(live,group)).catch(()=>[]))folders.push(group+'/'+name+'/node_modules');
 for(const folder of folders){
  if(!await exists(join(live,folder)))continue;
  await mkdir(dirname(join(candidate,folder)),{recursive:true});
  // APFS and reflink-capable Linux filesystems clone without copying bytes; elsewhere this is an ordinary copy.
  const attempts=process.platform==='darwin'?[['-cR'],['-R']]:[['-a','--reflink=auto'],['-a']];
  let failure:unknown;
  for(const flags of attempts){
   try{await run('cp',[...flags,join(live,folder),join(candidate,folder)],{maxBuffer:16*1024*1024});failure=undefined;break;}
   catch(error){failure=error;await rm(join(candidate,folder),{recursive:true,force:true}).catch(()=>undefined);}
  }
  if(failure)throw failure;
 }
}

/** Copies the live source into `target` and remembers what it started from. An existing target is replaced only when it is a candidate. */
export async function prepareCandidate(live:string,target:string,reset=false):Promise<{files:number}>{
 if(await exists(target)){
  if(!reset)throw new AppError('conflict','개발용 복사본이 이미 있습니다. 이어서 쓰거나 reset으로 새로 만드세요(수정한 내용은 사라집니다).',409);
  await readMarker(target);
  await rm(target,{recursive:true,force:true});
 }
 const tree=await scanTree(live);
 await mkdir(target,{recursive:true,mode:0o700});
 await writeMarker(target,{format:UPGRADE_FORMAT,createdAt:new Date().toISOString(),base:baseOf(tree)});
 for(const [path,entry] of tree){const to=join(target,path);await mkdir(dirname(to),{recursive:true});await copyFile(join(live,path),to);await chmod(to,entry.mode);}
 await cloneDependencies(live,target);
 return {files:tree.size};
}

/**
 * Brings live changes made since the copy was taken into the candidate. A file the agent did not touch follows live;
 * one both sides changed differently stays as the agent left it and is reported, because merging it is the agent's decision.
 */
export async function syncCandidate(live:string,candidate:string):Promise<{updated:string[];conflicts:string[]}>{
 const marker=await readMarker(candidate),[liveTree,candidateTree]=await Promise.all([scanTree(live),scanTree(candidate)]);
 const base={...marker.base},updated:string[]=[],conflicts:string[]=[];
 for(const path of new Set([...liveTree.keys(),...candidateTree.keys()])){
  const l=liveTree.get(path)?.sha256,c=candidateTree.get(path)?.sha256,b=marker.base[path];
  if(l===b)continue;
  if(c===l){if(l===undefined)delete base[path];else base[path]=l;continue;}
  if(c!==b){conflicts.push(path);continue;}
  const to=join(candidate,path);
  if(l===undefined){await unlink(to);delete base[path];}
  else{await mkdir(dirname(to),{recursive:true});await copyFile(join(live,path),to);await chmod(to,liveTree.get(path)!.mode);base[path]=l;}
  updated.push(path);
 }
 await writeMarker(candidate,{...marker,base});
 return {updated,conflicts};
}
/** After the candidate has become live (or live was put back), its starting point is whatever live is now. */
/** Marks a tree assembled outside `prepareCandidate` (a tagged release) as a candidate made against live as it is now. */
export async function markCandidate(live:string,candidate:string){await writeMarker(candidate,{format:UPGRADE_FORMAT,createdAt:new Date().toISOString(),base:baseOf(await scanTree(live))});}
export async function rebaseCandidate(live:string,candidate:string){await writeMarker(candidate,{...await readMarker(candidate),base:baseOf(await scanTree(live))});}

// ---- The plan: what an upgrade would change, and why it may not ----
export interface UpgradePlan {files:UpgradeFile[];problems:{path:string;reason:string}[];conflicts:string[];migrations:string[];totalBytes:number;manifestHash:string;confirm:string}
export const manifestOf=(files:readonly UpgradeFile[])=>sha256(canonical({format:UPGRADE_FORMAT,files:files.map(({path,op,before_sha256,after_sha256})=>({path,op,before_sha256,after_sha256}))}));

/**
 * `review:false` is for tagged releases, which nobody reads line by line before they apply: binary files and long diffs are then
 * allowed. Every rule about what may change at all still applies.
 */
export async function planUpgrade(live:string,candidate:string,{review=true}:{review?:boolean}={}):Promise<UpgradePlan>{
 const marker=await readMarker(candidate),[liveTree,candidateTree]=await Promise.all([scanTree(live),scanTree(candidate)]);
 const existingMigrations=[...liveTree.keys()].filter(path=>path.startsWith(sourceMigrationDirectory)).map(path=>path.slice(sourceMigrationDirectory.length));
 const files:UpgradeFile[]=[],problems:UpgradePlan['problems']=[],conflicts:string[]=[],migrations:string[]=[];
 let totalBytes=0;
 for(const path of [...new Set([...liveTree.keys(),...candidateTree.keys()])].sort()){
  const before=liveTree.get(path),after=candidateTree.get(path);
  // Only content is compared: write tools do not keep the executable bit, and that must not read as a change.
  if(before?.sha256===after?.sha256)continue;
  const op=!before?'create':!after?'delete':'modify';
  if(marker.base[path]!==before?.sha256)conflicts.push(path);
  const problem=sourcePatchPathProblem(path,op==='create'?'create':'modify',existingMigrations);
  if(problem)problems.push({path,reason:problem});
  if(after&&after.size>upgradeLimits.fileBytes)problems.push({path,reason:'file is larger than '+upgradeLimits.fileBytes+' bytes'});
  if(op==='create'&&path.startsWith(sourceMigrationDirectory))migrations.push(path.slice(sourceMigrationDirectory.length));
  const [beforeBytes,afterBytes]=await Promise.all([before?readFile(join(live,path)):null,after?readFile(join(candidate,path)):null]);
  const beforeText=beforeBytes?textOf(beforeBytes):'',afterText=afterBytes?textOf(afterBytes):'';
  const counts=beforeText!==null&&afterText!==null?unifiedDiff(beforeText,afterText,path):null;
  // The owner must be able to read every changed line before approving: binary files and diffs too long to show are refused.
  if(counts===null){if(review)problems.push({path,reason:'not a text file, so the owner cannot review it'});}
  else if(counts.truncated&&review)problems.push({path,reason:'the change is too large to review in full (over 64 KB of diff); split it'});
  totalBytes+=afterBytes?.length??0;
  files.push({path,op,before_sha256:before?.sha256??null,after_sha256:after?.sha256??null,after_bytes:afterBytes?.length??0,mode:before?.mode??after?.mode??0o644,lines_added:counts?.added??null,lines_removed:counts?.removed??null});
 }
 if(files.length>upgradeLimits.files)problems.push({path:'(전체)',reason:'more than '+upgradeLimits.files+' files change at once'});
 if(totalBytes>upgradeLimits.bytes)problems.push({path:'(전체)',reason:'changed files are larger than '+upgradeLimits.bytes+' bytes together'});
 const manifestHash=manifestOf(files);
 return {files,problems,conflicts,migrations,totalBytes,manifestHash,confirm:manifestHash.slice(0,12)};
}

/** What the owner is shown for one changed file. */
export async function diffOf(live:string,stage:string,file:UpgradeFile){
 const before=file.op==='create'?'':textOf(await readFile(join(live,file.path)).catch(()=>Buffer.alloc(0)));
 const after=file.op==='delete'?'':textOf(await readFile(join(stage,file.path)).catch(()=>Buffer.alloc(0)));
 if(before===null||after===null)return {path:file.path,diff:null,truncated:false};
 const {text,truncated}=unifiedDiff(before,after,file.path);
 return {path:file.path,diff:text,truncated};
}

/** Copies the changed files out of the candidate so that what the owner approves cannot change afterwards. */
export async function freezeStage(candidate:string,stage:string,files:readonly UpgradeFile[]){
 for(const file of files){
  if(file.op==='delete')continue;
  const bytes=await readFile(join(candidate,file.path));
  if(bytesHash(bytes)!==file.after_sha256)throw new AppError('conflict','개발용 복사본이 검토 중에 바뀌었습니다. 다시 제안하세요: '+file.path,409);
  const to=join(stage,file.path);
  await mkdir(dirname(to),{recursive:true});await writeFile(to,bytes,{mode:0o600});
 }
}
export async function verifyStage(stage:string,files:readonly UpgradeFile[]){
 for(const file of files){
  if(file.op==='delete')continue;
  if(bytesHash(await readFile(join(stage,file.path)).catch(()=>Buffer.alloc(0)))!==file.after_sha256)throw new AppError('conflict','보관한 변경 내용이 달라졌습니다: '+file.path,409);
 }
}

// ---- Applying, with the old files kept until the new version has proven itself ----
const Journal=z.object({
 phase:z.enum(['applying','applied','reverting','restored']),
 entries:z.array(z.object({path:z.string(),op:z.enum(['create','modify','delete']),before_sha256:z.string().nullable(),after_sha256:z.string().nullable(),beforeMode:z.number().nullable(),mode:z.number()}).strict()),
 createdDirs:z.array(z.string()),
}).strict();
type Journal=z.infer<typeof Journal>;
const journalPath=(dir:string)=>join(dir,'journal.json');
const writeJournal=(dir:string,journal:Journal)=>writeFile(journalPath(dir),JSON.stringify(journal),{mode:0o600});
export const readJournal=async(dir:string)=>Journal.parse(JSON.parse(await readFile(journalPath(dir),'utf8')));

async function placeFile(from:string,to:string,mode:number){
 await mkdir(dirname(to),{recursive:true});
 const temporary=to+'.upgrade-tmp';
 await copyFile(from,temporary);await chmod(temporary,mode);
 try{await rename(temporary,to);}catch(error){await unlink(temporary).catch(()=>undefined);throw error;}
}
const liveHash=async(root:string,path:string)=>{try{return bytesHash(await readFile(join(root,path)));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}};

/** Live must still be exactly what the proposal was made against; otherwise someone else's change would be overwritten unseen. */
export async function recheckLive(live:string,files:readonly UpgradeFile[]){
 const moved:string[]=[];
 for(const file of files)if(await liveHash(live,file.path)!==file.before_sha256)moved.push(file.path);
 if(moved.length)throw new AppError('conflict','제안한 뒤 실행 중인 소스가 바뀌었습니다. 복사본을 sync한 뒤 다시 제안하세요: '+moved.slice(0,5).join(', '),409);
}

/** Saves every file that is about to change, then writes the new ones and checks them byte for byte. */
export async function writeUpgrade(live:string,dir:string,files:readonly UpgradeFile[]){
 const stage=join(dir,'stage'),saved=join(dir,'rollback'),entries:Journal['entries']=[],createdDirs:string[]=[];
 for(const file of files){
  const info=file.op==='create'?undefined:await lstat(join(live,file.path));
  entries.push({path:file.path,op:file.op,before_sha256:file.before_sha256,after_sha256:file.after_sha256,beforeMode:info?info.mode&0o777:null,mode:info?info.mode&0o777:file.mode});
  if(file.op==='create'){
   // Directories the upgrade creates are removed again on a rollback, once they are empty.
   for(let current=dirname(file.path);current!=='.'&&!createdDirs.includes(current)&&!await exists(join(live,current));current=dirname(current))createdDirs.push(current);
  }else{
   await mkdir(dirname(join(saved,file.path)),{recursive:true});
   await copyFile(join(live,file.path),join(saved,file.path));
   if(await liveHash(saved,file.path)!==file.before_sha256)throw new AppError('internal_error','롤백용 사본이 원본과 다릅니다: '+file.path,500);
  }
 }
 await writeJournal(dir,{phase:'applying',entries,createdDirs});
 for(const file of files){
  if(file.op==='delete')await unlink(join(live,file.path));
  else await placeFile(join(stage,file.path),join(live,file.path),entries.find(entry=>entry.path===file.path)!.mode);
 }
 for(const file of files)if(await liveHash(live,file.path)!==file.after_sha256)throw new AppError('internal_error','적용한 파일이 보관한 내용과 다릅니다: '+file.path,500);
 await writeJournal(dir,{phase:'applied',entries,createdDirs});
}

/** Puts every saved file back, removes what the upgrade created and proves it. Safe to run again after an interruption. */
export async function restoreUpgrade(live:string,dir:string){
 // No journal means the failure came before the first live file was written: there is nothing to put back.
 const journal=await readJournal(dir).catch(error=>{if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}),saved=join(dir,'rollback');
 if(!journal)return;
 await writeJournal(dir,{...journal,phase:'reverting'});
 for(const entry of journal.entries){
  if(entry.op==='create')await unlink(join(live,entry.path)).catch(error=>{if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;});
  else await placeFile(join(saved,entry.path),join(live,entry.path),entry.beforeMode??entry.mode);
 }
 for(const directory of [...journal.createdDirs].sort((a,b)=>b.split('/').length-a.split('/').length))await rmdir(join(live,directory)).catch(error=>{if(!['ENOENT','ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code??''))throw error;});
 for(const entry of journal.entries)if(await liveHash(live,entry.path)!==entry.before_sha256)throw new AppError('internal_error','되돌린 파일이 원본과 다릅니다: '+entry.path,500);
 await writeJournal(dir,{...journal,phase:'restored'});
}

export interface UpgradeRuntime {
 /** Returns where the backup went. Failing here changes nothing. */
 backup():Promise<string>;
 /** Stops AgentOS. Refusing (work in progress) changes nothing. */
 stop():Promise<void>;
 /** The new tree must type-check. */
 verify():Promise<void>;
 /** The web bundle must build from the new tree. */
 build():Promise<void>;
 start():Promise<void>;
 /** The restarted AgentOS must be ready. */
 health():Promise<void>;
}
export type UpgradeProgress=(name:UpgradeStep['name'],state:UpgradeStep['state'],detail?:string)=>Promise<void>;
export type UpgradeOutcome={state:'succeeded'|'rolled_back'|'failed'|'uncertain'|'reverted';message:string;backup:string|null};
const describe=(error:unknown)=>(error instanceof Error?error.message:'알 수 없는 오류').slice(0,1500);

/**
 * backup → stop → write → verify → build → start → health. Before the stop nothing has changed. After it, any failure puts the old
 * files back, rebuilds when the build had replaced the web bundle, restarts the old version and waits for it. If that does not
 * work either, the result is `uncertain` and the saved files are left where the owner can use them.
 */
export async function applyUpgrade(input:{live:string;dir:string;files:readonly UpgradeFile[];runtime:UpgradeRuntime;progress:UpgradeProgress}):Promise<UpgradeOutcome>{
 const {live,dir,files,runtime,progress}=input;
 let backup:string|null=null;
 const step=async<T>(name:UpgradeStep['name'],work:()=>Promise<T>,detail=''):Promise<T>=>{
  await progress(name,'running',detail);
  try{const value=await work();await progress(name,'ok',detail);return value;}
  catch(error){await progress(name,'failed',describe(error));throw error;}
 };
 try{
  await step('recheck',async()=>{await recheckLive(live,files);await verifyStage(join(dir,'stage'),files);});
  backup=await step('backup',()=>runtime.backup());
  await step('stop',()=>runtime.stop());
 }catch(error){return {state:'failed',message:describe(error)+' — 아무것도 바꾸지 않았습니다.',backup};}
 let bundleReplaced=false,failure:unknown;
 try{
  await step('apply',()=>writeUpgrade(live,dir,files));
  await step('verify',()=>runtime.verify());
  bundleReplaced=true;
  await step('build',()=>runtime.build());
  await step('start',()=>runtime.start());
  await step('health',()=>runtime.health());
  return {state:'succeeded',message:'새 버전으로 바꾸고 다시 시작해 정상임을 확인했습니다.',backup};
 }catch(error){failure=error;}
 // Everything below puts the previous version back; it must not stop at the first thing that goes wrong.
 try{
  await progress('rollback','running',describe(failure));
  await runtime.stop().catch(()=>undefined);
  await restoreUpgrade(live,dir);
  if(bundleReplaced)await runtime.build();
  await runtime.start();await runtime.health();
  await progress('rollback','ok','이전 버전으로 되돌렸고 정상입니다.');
  return {state:'rolled_back',message:'새 버전이 확인을 통과하지 못해 이전 버전으로 되돌렸습니다: '+describe(failure),backup};
 }catch(error){
  await progress('rollback','failed',describe(error));
  return {state:'uncertain',message:'되돌리기까지 실패했습니다. 저장해 둔 이전 파일은 '+join(dir,'rollback')+'에 있습니다: '+describe(error),backup};
 }
}

/** Puts the previous version back after a successful upgrade, with the same protections. Live must still be the upgraded version. */
export async function revertUpgrade(input:{live:string;dir:string;runtime:Pick<UpgradeRuntime,'stop'|'build'|'start'|'health'>;progress:UpgradeProgress}):Promise<UpgradeOutcome>{
 const {live,dir,runtime,progress}=input;
 const journal=await readJournal(dir);
 if(journal.phase!=='applied')return {state:'failed',message:'되돌릴 수 있는 업그레이드가 아닙니다('+journal.phase+').',backup:null};
 try{
  const moved:string[]=[];
  for(const entry of journal.entries)if(await liveHash(live,entry.path)!==entry.after_sha256)moved.push(entry.path);
  if(moved.length)throw new AppError('conflict','업그레이드 뒤에 소스가 다시 바뀌어 자동으로 되돌릴 수 없습니다: '+moved.slice(0,5).join(', '),409);
  await progress('stop','running');await runtime.stop();await progress('stop','ok');
 }catch(error){await progress('revert','failed',describe(error));return {state:'failed',message:describe(error)+' — 아무것도 바꾸지 않았습니다.',backup:null};}
 try{
  await progress('revert','running');
  await restoreUpgrade(live,dir);
  await runtime.build();await runtime.start();await runtime.health();
  await progress('revert','ok','이전 버전으로 되돌렸고 정상입니다.');
  return {state:'reverted',message:'이전 버전으로 되돌렸습니다.',backup:null};
 }catch(error){
  await progress('revert','failed',describe(error));
  return {state:'uncertain',message:'되돌리기에 실패했습니다. 저장해 둔 이전 파일은 '+join(dir,'rollback')+'에 있습니다: '+describe(error),backup:null};
 }
}

