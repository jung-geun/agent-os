import {execFile,spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import {lstat,opendir,realpath,statfs} from 'node:fs/promises';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {fileURLToPath} from 'node:url';
import {z} from 'zod';
import {PrivateStore} from './config.ts';

const execute=promisify(execFile),minimumAgeMs=24*60*60*1000;
export interface CleanupFile {path:string;dev:number;ino:number;size:number;mtimeMs:number;ctimeMs:number;allocatedBytes:number}
export interface DiskCleanupPreview {
 id:string;createdAt:string;expiresAt:string;scope:'mac-host-npm-content-cache';path:string;
 selectedFiles:number;selectedBytes:number;selectedLogicalBytes:number;immediateAvailableBytes:number;
 preserved:string[];note:string;
}
export interface DiskCleanupPlan {preview:DiskCleanupPreview;files:CleanupFile[];hostHome:string;measurementPath:string;rootIdentity:{dev:number;ino:number}}
export interface DiskCleanupResult {selectedFiles:number;selectedBytes:number;removedFiles:number;removedAllocatedBytes:number;skippedFiles:number;failedFiles:number;retainedFiles?:number;quarantinePath?:string|null;retainedEntries?:{entry:string;originalRelativePath:string}[];immediateAvailableBeforeBytes:number;immediateAvailableAfterBytes:number;observedAvailableDeltaBytes:number;note:string}
export const CleanupCustodyRecord=z.object({version:z.literal(1),operationId:z.uuid(),previewId:z.uuid(),rootPath:z.string(),rootIdentity:z.object({dev:z.number(),ino:z.number()}).strict(),quarantineName:z.string().regex(/^\.agentos-cleanup-[a-f0-9]{32}$/),quarantinePath:z.string(),entries:z.array(z.object({entry:z.string().regex(/^entry-[1-9][0-9]*$/),originalRelativePath:z.string().regex(/^([a-f0-9]{2}\/){2}[a-f0-9]{124}$/),dev:z.number(),ino:z.number(),size:z.number(),mtimeMs:z.number(),ctimeMs:z.number(),allocatedBytes:z.number()}).strict()).max(25_000)}).strict();
export function cleanupCustodyRecord(plan:DiskCleanupPlan,operationId:string){
 const quarantineName='.agentos-cleanup-'+plan.preview.id.replaceAll('-','');
 return CleanupCustodyRecord.parse({version:1,operationId,previewId:plan.preview.id,rootPath:plan.preview.path,rootIdentity:plan.rootIdentity,quarantineName,quarantinePath:join(plan.preview.path,quarantineName),entries:plan.files.map(({path,...identity},index)=>({entry:'entry-'+(index+1),originalRelativePath:path.slice(plan.preview.path.length+1),...identity}))});
}
/** Read old CLI evidence without rewriting or acknowledging an observer we do not own. */
export async function legacyCleanupBlock(privateDir:string):Promise<string|null>{
 try{
  const store=new PrivateStore(privateDir),lock=await store.get('resource-cleanup.lock'),text=await store.get('resource-cleanup-last.json');
  if(lock!==undefined)return 'A prior resource-cleanup lock exists. The host owner must establish the old process outcome before retaining/archiving its receipt and reconciling its lock.';
  if(text===undefined)return null;
  const receipt=z.object({state:z.enum(['running','uncertain','completed','completed_with_failures']),steps:z.array(z.object({state:z.enum(['completed','failed','uncertain','skipped'])}).passthrough()).optional()}).passthrough().safeParse(JSON.parse(text));
  if(!receipt.success)return 'The prior resource-cleanup receipt cannot be verified. No host resource action is allowed until the host owner reconciles the original evidence.';
  if(receipt.data.state==='running'||receipt.data.state==='uncertain'||receipt.data.steps?.some(step=>step.state==='uncertain'))return 'A prior resource cleanup is running or uncertain, including possible npm/pnpm work after memory commands. Verify the actual host process outcome; restarting Control or acknowledging the memory journal does not clear this receipt.';
  return null;
 }catch{return 'The prior resource-cleanup evidence cannot be read safely. No host resource action is allowed until the host owner reconciles it.';}
}
export async function assertNoPackageManagerWork(){
 // A fail-closed process snapshot, not an exclusive lock against external installs.
 const {stdout}=await execute('/bin/ps',['-axo','command='],{timeout:5000,maxBuffer:4*1024*1024,env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'}});
 if(/(?:^|[\s/])(?:npm|npx|pnpm|yarn|bun)(?:[\s/]|$)|npm-cli\.js|pnpm\.cjs|openclaw\.ai\/install\.sh/m.test(stdout))throw new AppError('cleanup_busy','A package-manager workload is active; no cache files are selected or deleted',409);
}
async function canonicalDirectory(path:string){
 const info=await lstat(path);
 if(!info.isDirectory()||info.isSymbolicLink()||info.uid!==process.getuid?.()||await realpath(path)!==path)throw new AppError('cleanup_unsafe','Cache namespace is not a canonical owner-owned directory',409);
}
async function cacheRoot(home:string){
 const root=await realpath(home);
 // Validate every ancestor below the actual home, not merely the leaf.
 for(const path of [root,join(root,'.npm'),join(root,'.npm','_cacache'),join(root,'.npm','_cacache','content-v2'),join(root,'.npm','_cacache','content-v2','sha512')]){
  try{await canonicalDirectory(path);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')throw new AppError('cleanup_unavailable','No eligible npm content-cache namespace exists; no broader cache or user directory is selected',409);throw error;}
 }
 return {home:root,path:join(root,'.npm','_cacache','content-v2','sha512')};
}
export async function previewDiskCleanup(options:{hostHome?:string;checkWork?:()=>Promise<void>;now?:number}={}):Promise<DiskCleanupPlan>{
 await (options.checkWork??assertNoPackageManagerWork)();
 const now=options.now??Date.now(),root=await cacheRoot(options.hostHome??homedir()),files:CleanupFile[]=[];
 const deadline=Date.now()+5000;let visited=0;
 const checkBound=()=>{if(++visited>25_000||Date.now()>deadline)throw new AppError('cleanup_bound','Cache preview exceeded its safe scan bound; nothing was selected',409);};
 // npm sha512 content keys have precisely two hex directories and a 124-hex leaf.
 for await(const first of await opendir(root.path)){
  checkBound();if(!/^[a-f0-9]{2}$/.test(first.name)||!first.isDirectory())continue;
  const firstPath=join(root.path,first.name);await canonicalDirectory(firstPath);
  for await(const second of await opendir(firstPath)){
   checkBound();if(!/^[a-f0-9]{2}$/.test(second.name)||!second.isDirectory())continue;
   const secondPath=join(firstPath,second.name);await canonicalDirectory(secondPath);
   for await(const item of await opendir(secondPath)){
    checkBound();if(!/^[a-f0-9]{124}$/.test(item.name)||!item.isFile())continue;
    const path=join(secondPath,item.name),info=await lstat(path);
    if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.()||info.nlink!==1||now-info.mtimeMs<minimumAgeMs||now-info.ctimeMs<minimumAgeMs)continue;
    files.push({path,dev:info.dev,ino:info.ino,size:info.size,mtimeMs:info.mtimeMs,ctimeMs:info.ctimeMs,allocatedBytes:info.blocks*512});
   }
  }
 }
 const measurementPath=root.path,disk=await statfs(measurementPath,{bigint:true}),rootInfo=await lstat(root.path);
 return {hostHome:root.home,measurementPath,files,rootIdentity:{dev:rootInfo.dev,ino:rootInfo.ino},preview:{id:randomUUID(),createdAt:new Date(now).toISOString(),expiresAt:new Date(now+60_000).toISOString(),scope:'mac-host-npm-content-cache',path:root.path,selectedFiles:files.length,selectedBytes:files.reduce((sum,file)=>sum+file.allocatedBytes,0),selectedLogicalBytes:files.reduce((sum,file)=>sum+file.size,0),immediateAvailableBytes:Number(disk.bavail*disk.bsize),preserved:['user files and credentials','all backups, releases and rollback data','installed dependencies and pnpm stores','Docker images, containers, build cache and volumes','APFS snapshots, swap files and purgeable estimates'],note:'Only unchanged, single-link npm content-cache files older than 24 hours are eligible. Selected bytes are allocated blocks, not guaranteed recoverable space. APFS clones, snapshots and concurrent writes can change the actual availability delta.'}};
}
export const secureCacheCleanupBinary=fileURLToPath(new URL('../../../.build/metrics/cache-cleanup',import.meta.url));
const NativeReceipt=z.object({removedFiles:z.number().int().nonnegative(),removedAllocatedBytes:z.number().nonnegative(),skippedFiles:z.number().int().nonnegative(),failedFiles:z.number().int().nonnegative(),retainedFiles:z.number().int().nonnegative(),retainedEntries:z.array(z.number().int().min(1).max(25_000)).max(25_000),quarantineName:z.string().regex(/^\.agentos-cleanup-[a-f0-9]{32}$/).nullable()}).strict();
export async function executeSecureCacheDeletion(plan:DiskCleanupPlan,binary=secureCacheCleanupBinary){
 const info=await lstat(binary).catch(()=>null);
 if(!info?.isFile()||info.isSymbolicLink()||info.uid!==process.getuid?.()||!(info.mode&0o111)||(info.mode&0o022))throw new AppError('cleanup_unavailable','Secure native cache helper is unavailable; install the hash-checked release binary .build/metrics/cache-cleanup. No pathname-deletion fallback is permitted',503);
 const manifest=plan.files.map(file=>{
  const relative=file.path.slice(plan.preview.path.length+1);
  if(!file.path.startsWith(plan.preview.path+'/')||!/^([a-f0-9]{2}\/){2}[a-f0-9]{124}$/.test(relative)||resolve(file.path)!==file.path)throw new AppError('cleanup_unsafe','Invalid selected cache file',409);
  return `${relative}\t${file.dev}\t${file.ino}\t${file.size}\t${file.mtimeMs}\t${file.ctimeMs}\t${file.allocatedBytes}\n`;
 }).join('');
 const {promise,resolve:finish,reject}=Promise.withResolvers<z.infer<typeof NativeReceipt>>();
  const child=spawn(binary,[plan.preview.path,String(plan.rootIdentity.dev),String(plan.rootIdentity.ino),plan.preview.id.replaceAll('-','')],{stdio:['pipe','pipe','ignore'],env:{PATH:'/usr/bin:/bin',LANG:'C',LC_ALL:'C'},cwd:'/'});
  let stdout='';const timer=setTimeout(()=>{child.kill('SIGKILL');},120_000);
  child.stdout.on('data',(chunk:Buffer)=>{stdout+=chunk.toString('utf8');if(stdout.length>262144)child.kill('SIGKILL');});
  child.stdin.on('error',()=>{ /* close/error settles execution; never retry a partial manifest */ });
  child.once('error',error=>{clearTimeout(timer);reject(error);});
  child.once('close',(code,signal)=>{clearTimeout(timer);if(code!==0||signal){reject(new Error('Secure deletion did not return an authoritative receipt'));return;}try{finish(NativeReceipt.parse(JSON.parse(stdout)));}catch(error){reject(error);}});
  child.stdin.end(manifest);
 return promise;
}
export async function applyDiskCleanup(plan:DiskCleanupPlan,options:{checkWork?:()=>Promise<void>;now?:number;nativeBinary?:string}={}):Promise<DiskCleanupResult>{
 if((options.now??Date.now())>Date.parse(plan.preview.expiresAt))throw new AppError('cleanup_expired','The preview expired; generate and confirm a new preview',409);
 await (options.checkWork??assertNoPackageManagerWork)();
 const root=await cacheRoot(plan.hostHome);
 if(root.path!==plan.preview.path)throw new AppError('cleanup_unsafe','Cache namespace changed after preview',409);
 const before=await statfs(plan.measurementPath,{bigint:true});
 const receipt=await executeSecureCacheDeletion(plan,options.nativeBinary);
 const after=await statfs(plan.measurementPath,{bigint:true}),beforeBytes=Number(before.bavail*before.bsize),afterBytes=Number(after.bavail*after.bsize);
 return {selectedFiles:plan.preview.selectedFiles,selectedBytes:plan.preview.selectedBytes,removedFiles:receipt.removedFiles,removedAllocatedBytes:receipt.removedAllocatedBytes,skippedFiles:receipt.skippedFiles,failedFiles:receipt.failedFiles,retainedFiles:receipt.retainedFiles,quarantinePath:receipt.quarantineName?join(root.path,receipt.quarantineName):null,retainedEntries:receipt.retainedEntries.map(index=>{const file=plan.files[index-1];if(!file)throw Error('Invalid native custody entry');return {entry:'entry-'+index,originalRelativePath:file.path.slice(root.path.length+1)};}),immediateAvailableBeforeBytes:beforeBytes,immediateAvailableAfterBytes:afterBytes,observedAvailableDeltaBytes:afterBytes-beforeBytes,note:'Removed allocated bytes are not a freed-space guarantee. Availability delta includes unrelated filesystem activity. Replaced files are restored or retained without deletion; any reported quarantine path requires owner review, not automatic cleanup. No user data, backups, pnpm stores, Docker resources or APFS snapshots were removed.'};
}
