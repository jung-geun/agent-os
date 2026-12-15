import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {constants} from 'node:fs';
import {chmod,lstat,mkdir,open,readdir,realpath} from 'node:fs/promises';
import {join,posix,resolve} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Database,Sql} from '@agent-os/db';
import lockfile from 'proper-lockfile';
import {MAIN_OPENCLAW_VERSION} from '../apps/control/src/main-gateway/archive-constants.ts';
import {resolveSelectedNativeRuntime} from '../apps/control/src/main-gateway/native-selection.ts';
import {resolveNativeOpenClawRuntime,type NativeOpenClawRuntime} from '../apps/control/src/main-gateway/native-release.ts';
import {readPrivate,writePrivate,privateDirectory} from '../apps/control/src/main-gateway/private-state.ts';

const require=createRequire(import.meta.url),tar=createRequire(require.resolve('openclaw'))('tar') as {c:(options:Record<string,unknown>,paths:string[])=>Promise<void>;t:(options:Record<string,unknown>)=>Promise<void>;x:(options:Record<string,unknown>)=>Promise<void>};
const Version=z.string().regex(/^\d{4}\.\d{1,2}\.\d{1,2}$/),Hash=z.string().regex(/^[a-f0-9]{64}$/);
const Selection=z.object({runtimeId:z.uuid().nullable(),version:Version,transitionId:z.uuid()}).strict();
export const BackupNativeRuntime=z.discriminatedUnion('source',[
 z.object({source:z.literal('bundled'),selection:Selection.refine(s=>s.runtimeId===null)}).strict(),
 z.object({source:z.literal('managed'),selection:Selection.refine(s=>s.runtimeId!==null),archive:z.literal('native-runtime/package.tar'),sha256:Hash,buildId:z.string().min(1).max(161),integrity:z.string().regex(/^sha512-[A-Za-z0-9+/]{86}==$/),lockSha256:Hash}).strict()
]);
export type BackupNativeRuntime=z.infer<typeof BackupNativeRuntime>;
export const NATIVE_TRANSIENT_PATHS=['tmp','native/codex/tmp/arg0-macos'] as const;
export const NativeRetiredState=z.object({name:z.string().regex(/^main-(?:openclaw|workspace)\.native-(?:restore|displaced)-[a-fA-F0-9-]+$/),archive:z.string().regex(/^retired-native\/main-(?:openclaw|workspace)\.native-(?:restore|displaced)-[a-fA-F0-9-]+\.tar$/),sha256:Hash}).strict().refine(value=>value.archive==='retired-native/'+value.name+'.tar','Retired native archive identity mismatch');
/** Lease file beside the Control database; backups must neither archive it nor hold a database transaction (a long SQLite write lock would stall Control's own shutdown writes). */
export const backupCustodyLock=(databaseFile:string)=>databaseFile+'.backup-custody.lock';
export async function withNativeBackupCustody<T>(db:Database,execution:'host'|'sandbox',work:()=>Promise<T>):Promise<T>{
 const file=db.raw.location();if(!file)throw new Error('Backup custody requires a file-backed Control database');
 let release:()=>Promise<void>,compromised=false;
 try{release=await lockfile.lock(file,{lockfilePath:backupCustodyLock(file),stale:30000,update:10000,retries:0,onCompromised:()=>{compromised=true;}});}
 catch(error){if((error as NodeJS.ErrnoException).code==='ELOCKED')throw new AppError('backup_native_maintenance','Another backup holds native custody; this backup has not stopped any service',409);throw error;}
 try{
  const pending=execution==='host'?await db.sql`SELECT key FROM settings WHERE (key='native-openclaw-transition' AND COALESCE(value->>'phase','') NOT IN ('ready','rolled_back')) OR (key='native-openclaw-lifecycle' AND COALESCE(value->>'phase','')<>'ready') LIMIT 1`:[];
  if(pending.length)throw new AppError('backup_native_maintenance','Complete explicit native recovery before backup; retained source checkpoints must not be discarded',409);
  const result=await work();if(compromised)throw new AppError('backup_native_maintenance','Backup custody lease was lost during backup; treat this backup as unverified',409);return result;
 }finally{if(!compromised)await release();}
}
/** Retired candidate state/workspace is inert history: preserve links, never dereference or restore it as live state. */
export async function captureRetiredNativeStates(home:string,privateDir:string,target:string):Promise<z.infer<typeof NativeRetiredState>[]>{
 const result:z.infer<typeof NativeRetiredState>[]=[];
 const history=join(home,'retired-native');let saved:string[]=[];
 try{const info=await lstat(history);if(!info.isDirectory()||info.isSymbolicLink()||await realpath(history)!==resolve(history))throw new Error('Retired native history must be a canonical directory');saved=await readdir(history);}catch(failure){if((failure as NodeJS.ErrnoException).code!=='ENOENT')throw failure;}
 for(const filename of saved.sort()){
  const record=NativeRetiredState.parse({name:filename.replace(/\.tar$/,''),archive:'retired-native/'+filename,sha256:'0'.repeat(64)});await mkdir(join(target,'retired-native'),{recursive:true,mode:0o700});
  const input=await open(join(history,filename),constants.O_RDONLY|constants.O_NOFOLLOW),hash=createHash('sha256');
  try{const before=await input.stat();if(!before.isFile()||before.nlink!==1)throw new Error('Retired native history must contain single-link regular archives');const output=await open(join(target,record.archive),'wx',0o600);
   try{for await(const chunk of input.createReadStream({autoClose:false})){hash.update(chunk);await output.writeFile(chunk);}await output.sync();}finally{await output.close();}
   const after=await input.stat();if(before.size!==after.size||before.mtimeMs!==after.mtimeMs)throw new Error('Retired native history changed during backup');
  }finally{await input.close();}
  result.push({...record,sha256:hash.digest('hex')});
 }
 for(const [directory,stem] of [[privateDir,'main-openclaw'],[home,'main-workspace']] as const){for(const name of (await readdir(directory)).sort()){
  if(!name.startsWith(stem+'.native-restore-')&&!name.startsWith(stem+'.native-displaced-'))continue;
  const source=join(directory,name),record=NativeRetiredState.parse({name,archive:'retired-native/'+name+'.tar',sha256:'0'.repeat(64)}),root=await lstat(source);
  if(!root.isDirectory()||root.isSymbolicLink()||await realpath(source)!==resolve(source))throw new Error('Retired native state must be a canonical directory');
  const excluded=(path:string)=>stem==='main-openclaw'&&NATIVE_TRANSIENT_PATHS.some(part=>path===part||path.startsWith(part+'/'));
  async function inspect(path:string,relative:string):Promise<void>{for(const child of await readdir(path)){const rel=relative?relative+'/'+child:child;if(excluded(rel))continue;const full=join(path,child),info=await lstat(full);if(info.isDirectory())await inspect(full,rel);else if(!info.isFile()&&!info.isSymbolicLink())throw new Error('Retired native state contains an unknown special file');}}
  await inspect(source,'');await mkdir(join(target,'retired-native'),{mode:0o700,recursive:true});const file=join(target,record.archive);
  await tar.c({cwd:source,file,portable:true,follow:false,strict:true,filter:(path:string)=>!excluded(path.replace(/^(?:\.\/)+/,'').replace(/\/$/,''))},['.']);await chmod(file,0o600);
  result.push({...record,sha256:await digest(file)});
 }
 }
 return result;
}
const inside=(root:string,path:string)=>path===root||path.startsWith(root+'/');
async function digest(path:string){const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW),hash=createHash('sha256');try{const info=await file.stat();if(!info.isFile()||info.nlink!==1)throw new Error('Native runtime archive must be one regular file');for await(const chunk of file.createReadStream({autoClose:false}))hash.update(chunk);const after=await file.stat();if(info.size!==after.size||info.mtimeMs!==after.mtimeMs||info.ino!==after.ino)throw new Error('Native runtime archive changed during verification');return hash.digest('hex');}finally{await file.close();}}
async function verifyTree(root:string){
 if(await realpath(root)!==resolve(root))throw new Error('Native runtime root must be canonical');
 async function walk(path:string):Promise<void>{for(const name of await readdir(path)){const full=join(path,name),info=await lstat(full);if(info.isSymbolicLink()){const target=await realpath(full);if(!inside(root,target))throw new Error('Native runtime link escapes the installation');}else if(info.isDirectory())await walk(full);else if(!info.isFile())throw new Error('Native runtime contains a special file');}}
 await walk(root);
}
async function inspectArchive(file:string){
 const seen=new Map<string,{type:string;target?:string}>();let count=0,bytes=0,invalid:string|undefined;
 const refuse=(message:string)=>{invalid??=message;};
 try{await tar.t({file,strict:true,onReadEntry:(entry:{path:string;type:string;linkpath?:string;size:number})=>{
  if(invalid)return;const raw=entry.path;if(raw.startsWith('/')||raw.includes('\\')||raw.includes('\0')){refuse('Unsafe native runtime archive path');return;}
  const name=raw.replace(/^(?:\.\/)+/,'').replace(/\/$/,'');if(!name||name==='.')return;
  if(name.split('/').some(p=>!p||p==='.'||p==='..')||++count>200000){refuse('Unsafe or oversized native runtime archive');return;}
  bytes+=entry.size;if(bytes>8*1024**3){refuse('Native runtime archive payload exceeds its bound');return;}
  if(!['Directory','File','SymbolicLink','Link'].includes(entry.type)){refuse('Native runtime archive contains a special entry');return;}
  if(seen.has(name)){refuse('Native runtime archive repeats a path');return;}
  if(entry.type==='SymbolicLink'||entry.type==='Link'){
   const link=entry.linkpath??'';if(!link||link.startsWith('/')||link.includes('\\')||link.includes('\0')){refuse('Unsafe native runtime archive link');return;}
   const target=posix.normalize(entry.type==='Link'?link:posix.join(posix.dirname(name),link));if(target==='..'||target.startsWith('../')||target.startsWith('/')){refuse('Native runtime archive link escaped root');return;}seen.set(name,{type:entry.type,target});
  }else seen.set(name,{type:entry.type});
 }});}catch{refuse('Native runtime archive is malformed');}
 for(const [name]of seen){let parent=posix.dirname(name);while(parent!=='.'){const ancestor=seen.get(parent);if(ancestor&&ancestor.type!=='Directory')refuse('Native runtime archive has a non-directory parent');parent=posix.dirname(parent);}}
 if(!seen.has('installation.json')||!seen.has('package-lock.json')||!seen.has('node_modules/openclaw/openclaw.mjs'))refuse('Native runtime archive lacks its qualified entry artifacts');
 if(invalid)throw new AppError('native_archive_invalid',invalid,422);
}

/** Active package only; unselected candidates and process/checkpoint journals are not restored as authority. */
export async function captureNativeRuntime(privateDir:string,target:string):Promise<BackupNativeRuntime|undefined>{
 const runtime=await resolveSelectedNativeRuntime(privateDir),text=await readPrivate(join(privateDir,'openclaw-native','selected.json'));if(!text)return;
 const selection=Selection.parse(JSON.parse(text));if(!runtime){if(selection.runtimeId!==null||selection.version!==MAIN_OPENCLAW_VERSION)throw new Error('Bundled native runtime selection is inconsistent');return {source:'bundled',selection};}
 if(runtime.id!==selection.runtimeId||runtime.version!==selection.version)throw new Error('Selected native package does not match its state generation');
 await verifyTree(runtime.prefix);const directory=join(target,'native-runtime');await mkdir(directory,{mode:0o700});const file=join(directory,'package.tar');
 await tar.c({cwd:runtime.prefix,file,portable:true,noMtime:false,follow:false,strict:true},['.']);await chmod(file,0o600);await inspectArchive(file);
 return BackupNativeRuntime.parse({source:'managed',selection,archive:'native-runtime/package.tar',sha256:await digest(file),buildId:runtime.buildId,integrity:runtime.integrity,lockSha256:runtime.lockSha256});
}
export async function validateNativeRuntimeArchive(backup:string,runtime:BackupNativeRuntime):Promise<void>{
 if(runtime.source==='bundled'){if(runtime.selection.version!==MAIN_OPENCLAW_VERSION)throw new Error('Restore requires the matching bundled OpenClaw version');return;}
 const file=join(backup,runtime.archive);if(await digest(file)!==runtime.sha256)throw new AppError('native_archive_integrity','Native runtime archive hash mismatch',422);await inspectArchive(file);
}
/** Only a fresh destination is accepted; same selection ID is required by native state-generation guard. */
export async function restoreNativeRuntime(backup:string,runtime:BackupNativeRuntime,privateDir:string):Promise<NativeOpenClawRuntime|undefined>{
 await validateNativeRuntimeArchive(backup,runtime);await privateDirectory(privateDir);const directory=join(privateDir,'openclaw-native');await privateDirectory(directory);
 let restored:NativeOpenClawRuntime|undefined;
 if(runtime.source==='managed'){
  const packages=join(directory,'packages');await privateDirectory(packages);const prefix=join(packages,runtime.selection.runtimeId!);await mkdir(prefix,{mode:0o700});
  await tar.x({cwd:prefix,file:join(backup,runtime.archive),strict:true,preservePaths:false,preserveOwner:false,noChmod:false});await chmod(prefix,0o700);await verifyTree(prefix);
  restored=await resolveNativeOpenClawRuntime(privateDir,runtime.selection.runtimeId!);if(restored.version!==runtime.selection.version||restored.buildId!==runtime.buildId||restored.integrity!==runtime.integrity||restored.lockSha256!==runtime.lockSha256)throw new Error('Restored native runtime differs from the qualified backup');
 }
 if(await readPrivate(join(directory,'selected.json')))throw new Error('Native restore destination already has a selection');await writePrivate(join(directory,'selected.json'),runtime.selection);return restored;
}
/** Restore transaction only. GLOB keeps PostgreSQL LIKE's case-sensitive prefix match. */
export async function restoreNativeJournals(sql:Sql,backupId:string):Promise<void>{
 z.uuid().parse(backupId);
 await sql`INSERT INTO settings(key,value) SELECT ${'restore-history:'+backupId+':native:'}||key,value FROM settings WHERE key GLOB 'native-openclaw-*' OR key GLOB 'openclaw-native-package-*'`;
 await sql`DELETE FROM settings WHERE key GLOB 'native-openclaw-*' OR key GLOB 'openclaw-native-package-*'`;
}
