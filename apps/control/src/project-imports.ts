import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import {type FileHandle,chmod,cp,link,lstat,mkdir,open,readdir,readFile,realpath,rename,rm,rmdir,stat,statfs,unlink,writeFile} from 'node:fs/promises';
import {basename,dirname,join,resolve} from 'node:path';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ProjectImportBatch,ProjectImportCommit,ProjectImportCreate,ProjectImportResult,checkImportPath,importDirName,importLeftOut,importPathKey,looksLikePrivateKey,planProjectImport,
 projectImportLimits,projectImportProblemWords,projectImportQuota,type ProjectImportBatchResult,type ProjectImportCreated,type ProjectImportExclusion,type ProjectImportOnConflict,
 type ProjectImportProgress,type ProjectImportQuota,type ProjectImportStatus} from '@agent-os/contracts/project-import';
import type {Database} from '@agent-os/db';
import {pathInside} from './path-inside.ts';

/*
 * Project file import (docs/project-import.md; contract: packages/contracts/src/project-import.ts). The caller is the owner: the
 * routes see to that.
 *
 * The browser sends a manifest (relative paths and sizes), then the bytes in pieces, then asks to commit. Until the commit
 * everything lives in a staging folder of this import alone. The commit either moves it, whole, to a new folder below `targetRoot`
 * (a new project), or puts it into a folder of an existing project's work folder. What the service guarantees:
 *  - nothing is run: no install, no build, no git, no hook; new files are plain 0644, folders 0755;
 *  - secrets, system files, version-control metadata and by default installed dependencies and build output are left out, by name and
 *    for private keys by content;
 *  - unsafe paths and anything that is not a regular file refuse the manifest; files are created with O_EXCL|O_NOFOLLOW below
 *    folders this import made, and the staged tree is walked again before the commit;
 *  - an existing file is never replaced without `onConflict:'overwrite'`; a link or a file where a folder must go refuses the commit;
 *  - a commit is whole or nothing: files are put in place as hard links of the staged ones, replaced files are kept aside until the
 *    end, and a failure or a restart in the middle takes back exactly what is still ours (same inode) from the journal;
 *  - limits on the manifest, no file grows past the size it announced, and the free disk space is checked at the start and before
 *    every request of parts;
 *  - staging is cleaned by this service only where its own marker lies: on cancel, when idle or too old, at close, and at start for
 *    what an interrupted Control left behind.
 * Imports in progress are kept in memory: a lost connection is resumed from `progress`, a restart of Control ends them and the
 * client starts again. During a zero-downtime update two Controls share the folders for a while: markers and journals carry the
 * process id, and nothing of a process that still lives is swept.
 */

export interface ImportProjectFolder{workDir:string;archived:boolean}
type LimitName='idleMs'|'maxAgeMs'|'maxActive'|'evictMs'|'reserveFreeBytes'|'keepRecordMs';

export interface ProjectImportServiceOptions{
 /** Where new projects' folders are made. Inside the agent workspace, so a project may use one as its work folder. */
 targetRoot:string;
 /** Unfinished imports, one folder each, and the journal of commits. Private to Control: the journal decides what is taken back. */
 stagingRoot:string;
 journalDir:string;
 /** AgentOS private folders: no target may lie in or around them. */
 protectedRoots:readonly string[];
 /** The work folder of a project by id; null when there is none. */
 project(id:string):Promise<ImportProjectFolder|null>;
 audit?(type:string,payload:Record<string,unknown>):Promise<void>;
 onError?(error:unknown):void;
 now?():number;
 /** Free bytes on the file system of a path (tests replace it). */
 freeBytes?(path:string):Promise<number>;
 /** Writes one part at the end of an open file (tests replace it to fill the disk). */
 writePart?(handle:FileHandle,data:Buffer):Promise<void>;
 /** Puts one staged file in its place (tests replace it to stop a commit in the middle). */
 linkFile?(from:string,to:string):Promise<void>;
 limits?:Partial<Record<LimitName,number>>;
 quota?:ProjectImportQuota;
}

interface StagedFile{path:string;size:number;received:number;dropped:ProjectImportExclusion|null;/** An empty file already made for a commit. */made?:boolean}
interface Staged{
 id:string;name:string;projectId:string|null;/** The folder inside the project's work folder. */folder:string|null;
 dir:string;filesDir:string;files:StagedFile[];createdAt:number;touchedAt:number;state:'receiving'|'committing';
 expectedFiles:number;expectedBytes:number;receivedBytes:number;complete:number;dropped:Record<ProjectImportExclusion,number>;
 /** Folders below filesDir this import created and checked. */
 dirs:Set<string>;
 /** One change at a time per import. */
 tail:Promise<unknown>;
}

const markerName='agentos-import-staging.json',markerKind='agentos-project-import-staging';
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** One commit on disk: written before the first change to a project, "committed" after the last. */
const Journal=z.object({id:z.uuid(),name:z.string(),pid:z.number(),at:z.number(),state:z.enum(['moving','merging','committed']),result:ProjectImportResult,
 /** merging: the project's work folder, and `base` with the tree the links are made from (`files`) and what was replaced (`replaced`). */
 workDir:z.string().optional(),base:z.string().optional(),newDirs:z.array(z.string()).optional(),
 files:z.array(z.object({path:z.string(),replaces:z.boolean()})).optional()});
type Journal=z.infer<typeof Journal>;

const notFound=()=>new AppError('not_found','올리기를 찾을 수 없습니다. 시간이 지났거나 AgentOS가 다시 시작되었습니다. 처음부터 다시 올려 주세요.',404);
const errno=(error:unknown)=>(error as NodeJS.ErrnoException|null)?.code;
const diskFull=()=>new AppError('disk_full','AgentOS 컴퓨터의 디스크 공간이 부족합니다. 공간을 비운 뒤 이어서 올리거나 취소하세요.',507,true);
const isDiskFull=(error:unknown)=>errno(error)==='ENOSPC'||errno(error)==='EDQUOT';
const conflict=(paths:readonly string[])=>new AppError('import_conflict','프로젝트에 같은 파일이 '+paths.length+'개 있습니다. 예: '+paths[0],409,false,{count:paths.length,sample:paths.slice(0,projectImportLimits.maxReported)});
/** Whether a process other than this one, recorded in a marker, still runs (EPERM: it does, as another user). */
function alive(pid:unknown):boolean{
 if(typeof pid!=='number'||!Number.isSafeInteger(pid)||pid<=0||pid===process.pid)return false;
 try{process.kill(pid,0);return true;}catch(error){return errno(error)==='EPERM';}
}
const lookAt=(path:string)=>lstat(path,{bigint:true}).catch(error=>{if(errno(error)==='ENOENT')return null;throw error;});
/** A name of this import's own next to its target: a copy from another file system, or a file about to replace one. */
const parkedName=(id:string)=>'.agentos-import-'+id;

export class ProjectImportService{
 private readonly active=new Map<string,Staged>();
 private timer:ReturnType<typeof setInterval>|undefined;
 private started=false;
 /** One create at a time: it checks the free places and then takes one. */
 private gate:Promise<unknown>=Promise.resolve();
 private targetRoot='';
 private stagingRoot='';
 private journalDir='';
 private protectedRoots:string[]=[];
 constructor(private readonly options:ProjectImportServiceOptions){}
 private now(){return this.options.now?.()??Date.now();}
 private limit(name:LimitName){return this.options.limits?.[name]??projectImportLimits[name];}

 /** Makes the roots, refuses unsafe ones, takes back half-done commits and removes what an interrupted Control left in staging. */
 async start():Promise<void>{
  const roots:[string,number][]=[[this.options.targetRoot,0o755],[this.options.stagingRoot,0o700],[this.options.journalDir,0o700]],real:string[]=[];
  for(const [path,mode] of roots){
   const absolute=resolve(path);
   await mkdir(absolute,{recursive:true,mode});
   if(!(await lstat(absolute)).isDirectory())throw new AppError('invalid_input','올리기에 쓸 폴더가 실제 폴더가 아닙니다: '+absolute,500);
   real.push(await realpath(absolute));
  }
  [this.targetRoot,this.stagingRoot,this.journalDir]=real as [string,string,string];
  this.protectedRoots=[this.stagingRoot,this.journalDir];
  for(const root of this.options.protectedRoots)this.protectedRoots.push(resolve(root),await realpath(root).catch(()=>resolve(root)));
  if(this.isProtected(this.targetRoot))throw new AppError('invalid_input','AgentOS 비공개 폴더에는 올릴 수 없습니다.',500);
  await this.sweepLeftovers();
  this.started=true;
  this.timer=setInterval(()=>{void this.sweepIdle().catch(error=>this.options.onError?.(error));},60_000);
  this.timer.unref?.();
 }
 /** Stops and removes every unfinished import of this instance. A commit that is running ends first. */
 async close():Promise<void>{
  if(this.timer)clearInterval(this.timer);
  this.timer=undefined;
  this.started=false;
  await this.gate;
  for(const item of [...this.active.values()])await this.end(item,'closed').catch(error=>this.options.onError?.(error));
 }

 private isProtected(path:string){return this.protectedRoots.some(guarded=>pathInside(guarded,path)||pathInside(path,guarded));}
 private ready(){if(!this.started)throw new AppError('service_unavailable','폴더 올리기가 아직 준비되지 않았습니다.',503,true);}
 private item(id:string):Staged{
  this.ready();
  const item=this.active.get(id);
  if(!item)throw notFound();
  return item;
 }
 /** The audit is a record, not a condition: a failure to write it never undoes or repeats what happened. */
 private async note(type:string,payload:Record<string,unknown>):Promise<void>{try{await this.options.audit?.(type,payload);}catch(error){this.options.onError?.(error);}}
 private free(){return (this.options.freeBytes??freeBytesOf)(this.stagingRoot);}
 private serial<T>(item:Staged,work:()=>Promise<T>):Promise<T>{
  const next=item.tail.then(work,work);
  item.tail=next.catch(()=>undefined);
  return next;
 }
 /** The next step of an import, unless it was cancelled or expired while this one waited. */
 private turn<T>(item:Staged,work:()=>Promise<T>):Promise<T>{
  return this.serial(item,async()=>{
   if(this.active.get(item.id)!==item)throw notFound();
   item.touchedAt=this.now();
   return work();
  });
 }

 /** The manifest: checked whole, then a staging folder of its own. Nothing is written when anything is refused. */
 async create(input:unknown):Promise<ProjectImportCreated>{
  this.ready();
  const value=ProjectImportCreate.parse(input),quota=this.options.quota??projectImportQuota,plan=planProjectImport(value.files,value.options,quota);
  if(plan.rejected.length){
   const sample=plan.rejected.slice(0,projectImportLimits.maxReported).map(item=>({path:item.path,problem:item.problem}));
   throw new AppError('unsafe_path','올릴 수 없는 항목이 '+plan.rejected.length+'개 있습니다. 예: '+(sample[0]!.path||'(빈 경로)')+' — '+projectImportProblemWords[sample[0]!.problem],422,false,{rejected:plan.rejected.length,sample});
  }
  if(plan.over.files||plan.over.bytes)throw new AppError('quota_exceeded','한 번에 파일 '+quota.maxFiles+'개, '+Math.floor(quota.maxTotalBytes/1024/1024)+'MiB까지 올릴 수 있습니다.',413,false,{files:plan.files,bytes:plan.bytes,quota});
  if(!plan.files)throw new AppError('invalid_input','올릴 파일이 없습니다. 고른 파일이 모두 제외 대상입니다.',422,false,{dropped:plan.droppedBy});
  // What is already in the project is told now, so the owner decides before the bytes are sent; the commit looks again.
  let folder:string|null=null,existing:string[]=[];
  if(value.projectId){
   folder=folderName(value.name);
   existing=(await this.survey(await this.projectFolder(value.projectId),folder,plan.accepted.map(file=>file.path))).existing;
  }else await this.outsideRepository();
  await this.sweepIdle();
  const begin=this.gate.then(async():Promise<ProjectImportCreated>=>{
   this.ready();
   if(this.active.size>=this.limit('maxActive')){
    const quiet=[...this.active.values()].filter(item=>item.state==='receiving'&&this.now()-item.touchedAt>=this.limit('evictMs')).sort((a,b)=>a.touchedAt-b.touchedAt)[0];
    if(!quiet)throw new AppError('conflict','다른 폴더를 올리는 중입니다. 끝난 뒤 다시 시도하세요.',409,true);
    await this.end(quiet,'expired');
   }
   const pending=[...this.active.values()].reduce((sum,item)=>sum+item.expectedBytes-item.receivedBytes,0);
   if(await this.free()-pending-plan.bytes<this.limit('reserveFreeBytes'))throw diskFull();
   // What the client already left out by the same rules arrives as counts only; what the rules caught here is added.
   const dropped={...plan.droppedBy};
   for(const [reason,count] of Object.entries(value.leftOut) as [ProjectImportExclusion,number][])dropped[reason]=Math.min(Number.MAX_SAFE_INTEGER,dropped[reason]+count);
   const id=randomUUID(),dir=join(this.stagingRoot,id),now=this.now();
   const item:Staged={id,name:value.name,projectId:value.projectId??null,folder,dir,filesDir:join(dir,'files'),
    files:plan.accepted.map(file=>({path:file.path,size:file.size,received:0,dropped:null})),createdAt:now,touchedAt:now,state:'receiving',
    // Empty files have nothing to send.
    expectedFiles:plan.files,expectedBytes:plan.bytes,receivedBytes:0,complete:plan.accepted.filter(file=>file.size===0).length,dropped,dirs:new Set(),tail:Promise.resolve()};
   try{
    await mkdir(dir,{mode:0o700});
    await writeFile(join(dir,markerName),JSON.stringify({kind:markerKind,id,pid:process.pid,createdAt:now}),{flag:'wx',mode:0o600});
    await mkdir(item.filesDir,{mode:0o700});
   }catch(error){
    // Just made by this call under a fresh id, perhaps before its marker could be written.
    await rm(dir,{recursive:true,force:true}).catch(()=>undefined);
    throw isDiskFull(error)?diskFull():error;
   }
   this.active.set(id,item);
   await this.note('project.import.started',{importId:id,name:item.name,projectId:item.projectId,files:item.expectedFiles,bytes:item.expectedBytes,dropped});
   return {import:this.statusOf(item),files:item.files.map(file=>({path:file.path,size:file.size})),conflicts:{count:existing.length,sample:existing.slice(0,projectImportLimits.maxReported)}};
  });
  this.gate=begin.catch(()=>undefined);
  return begin;
 }

 /** Pieces of files. Each must continue its file exactly; a piece that does not fit refuses the request from that piece on. */
 async receive(id:string,input:unknown):Promise<ProjectImportBatchResult>{
  const item=this.item(id),pieces=ProjectImportBatch.parse(input).items.map(piece=>{
   const data=Buffer.from(piece.data,'base64');
   if(data.toString('base64')!==piece.data)throw new AppError('invalid_input','파일 조각이 올바른 base64가 아닙니다.',422);
   if(data.length>projectImportLimits.chunkBytes)throw new AppError('invalid_input','파일 조각이 너무 큽니다.',413);
   return {index:piece.index,offset:piece.offset,data};
  });
  const total=pieces.reduce((sum,piece)=>sum+piece.data.length,0);
  if(total>projectImportLimits.batchBytes)throw new AppError('invalid_input','한 번에 보낸 파일 조각이 너무 큽니다.',413);
  return this.turn(item,async()=>{
   if(await this.free()-total<this.limit('reserveFreeBytes'))throw diskFull();
   const items:ProjectImportBatchResult['items']=[];
   for(const piece of pieces){
    const file=item.files[piece.index];
    if(!file)throw new AppError('invalid_input','목록에 없는 파일 번호입니다: '+piece.index,422);
    if(file.dropped){items.push({index:piece.index,received:file.received,complete:true,dropped:file.dropped});continue;}
    if(piece.offset!==file.received)throw new AppError('offset_mismatch','파일 조각의 위치가 맞지 않습니다: '+file.path,409,false,{index:piece.index,received:file.received});
    if(file.received+piece.data.length>file.size)throw new AppError('invalid_input','알린 크기보다 많은 내용이 왔습니다: '+file.path,422,false,{index:piece.index,size:file.size});
    if(!piece.data.length){items.push({index:piece.index,received:file.received,complete:file.received===file.size,dropped:null});continue;}
    // The first part must show enough of the file to look for a private key; a shorter one would slip past the check.
    if(file.received===0&&piece.data.length<Math.min(file.size,projectImportLimits.sniffBytes))throw new AppError('invalid_input','파일의 첫 조각이 너무 짧습니다: '+file.path,422,false,{index:piece.index});
    if(file.received===0&&looksLikePrivateKey(piece.data)){
     // A private key under an innocent name: left out like any other secret, and said so.
     file.dropped='secret-content';item.expectedFiles--;item.expectedBytes-=file.size;item.dropped['secret-content']++;
     items.push({index:piece.index,received:0,complete:true,dropped:'secret-content'});
     continue;
    }
    await this.append(item,file,piece.data);
    file.received+=piece.data.length;item.receivedBytes+=piece.data.length;
    const complete=file.received===file.size;
    if(complete)item.complete++;
    items.push({index:piece.index,received:file.received,complete,dropped:null});
   }
   return {items,files:{expected:item.expectedFiles,complete:item.complete},bytes:{expected:item.expectedBytes,received:item.receivedBytes}};
  });
 }
 /** The folders of a file, each made by this import or checked to be a real folder inside the staging tree. */
 private async folderFor(item:Staged,path:string):Promise<string>{
  const parts=path.split('/');
  let dir=item.filesDir,rel='';
  for(const part of parts.slice(0,-1)){
   dir=join(dir,part);
   rel=rel?rel+'/'+part:part;
   if(item.dirs.has(rel))continue;
   try{await mkdir(dir,{mode:0o755});}catch(error){if(errno(error)!=='EEXIST')throw error;}
   if(!(await lstat(dir)).isDirectory())throw new AppError('unsafe_path','올리는 중 폴더가 바뀌었습니다: '+rel,409);
   item.dirs.add(rel);
  }
  return join(dir,parts[parts.length-1]!);
 }
 private async append(item:Staged,file:StagedFile,data:Buffer):Promise<void>{
  try{
   const target=await this.folderFor(item,file.path);
   // The first piece creates the file and fails when anything is already there; later pieces never follow a link.
   const flags=file.received===0?constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW:constants.O_WRONLY|constants.O_APPEND|constants.O_NOFOLLOW;
   const handle=await open(target,flags,0o644);
   try{
    const info=await handle.stat();
    if(!info.isFile()||info.nlink!==1||info.size!==file.received)throw new AppError('unsafe_path','올리는 중 파일이 바뀌었습니다: '+file.path,409);
    try{await(this.options.writePart??(async(to,part)=>{await to.writeFile(part);}))(handle,data);}
    catch(error){
     // Half a part (a full disk) is taken back: the file is again exactly what `received` says, and the part can be sent again.
     if(file.received===0)await unlink(target);else await handle.truncate(file.received);
     throw error;
    }
   }finally{await handle.close();}
  }catch(error){throw isDiskFull(error)?diskFull():error;}
 }

 async status(id:string):Promise<ProjectImportStatus>{
  this.ready();
  const item=this.active.get(id);
  if(item)return this.statusOf(item);
  const journal=await this.readJournal(id);
  if(journal?.state!=='committed')throw notFound();
  return finished(journal);
 }
 /** What the server has of every file, in upload order: where a client goes on after a lost connection. */
 async progress(id:string):Promise<ProjectImportProgress>{
  const item=this.item(id);
  // After whatever part is being written now.
  return this.turn(item,async()=>({files:item.files.map(file=>({path:file.path,size:file.size,received:file.received,dropped:file.dropped}))}));
 }
 private statusOf(item:Staged):ProjectImportStatus{
  const expires=Math.min(item.touchedAt+this.limit('idleMs'),item.createdAt+this.limit('maxAgeMs'));
  return {id:item.id,name:item.name,state:item.state,expiresAt:new Date(expires).toISOString(),files:{expected:item.expectedFiles,complete:item.complete},
   bytes:{expected:item.expectedBytes,received:item.receivedBytes},dropped:{...item.dropped},result:null};
 }

 /** A project's work folder with its links resolved: a real folder that is not AgentOS's own. */
 private async projectFolder(id:string):Promise<string>{
  const project=await this.options.project(id);
  if(!project)throw new AppError('not_found','프로젝트를 찾을 수 없습니다.',404);
  if(project.archived)throw new AppError('conflict','보관한 프로젝트에는 올릴 수 없습니다.',409);
  const path=await realpath(project.workDir).catch(()=>null);
  if(!path||!(await stat(path)).isDirectory())throw new AppError('conflict','프로젝트의 작업 폴더가 없습니다: '+project.workDir,409);
  if(this.isProtected(path))throw new AppError('forbidden','AgentOS 비공개 폴더에는 올릴 수 없습니다.',403);
  return path;
 }
 /** A new folder inside a git repository would open as that repository's project, not as one of its own. */
 private async outsideRepository():Promise<void>{
  for(let dir=this.targetRoot;;dir=dirname(dir)){
   if(await lookAt(join(dir,'.git')))throw new AppError('conflict','AgentOS 작업 공간이 git 저장소 안에 있어 새 프로젝트 폴더를 만들 수 없습니다: '+dir,409);
   if(dir===dirname(dir))return;
  }
 }
 /** What lies where the files of an import would go. A link, or a file in a folder's place (or the reverse), refuses the whole import. */
 private async survey(workDir:string,folder:string,paths:readonly string[]):Promise<{existing:string[];newDirs:string[]}>{
  const existing:string[]=[],newDirs:string[]=[],dirs=new Map<string,boolean>();
  const blocked=(path:string)=>new AppError('unsafe_path','프로젝트의 "'+path+'" 자리에 링크나 종류가 다른 항목이 있어 올릴 수 없습니다.',409);
  const isThere=async(rel:string):Promise<boolean>=>{
   const known=dirs.get(rel);
   if(typeof known==='boolean')return known;
   const above=rel.includes('/')?rel.slice(0,rel.lastIndexOf('/')):null;
   const info=above===null||await isThere(above)?await lookAt(join(workDir,rel)):null;
   if(info&&!info.isDirectory())throw blocked(rel);
   if(!info)newDirs.push(rel);
   dirs.set(rel,Boolean(info));
   return Boolean(info);
  };
  for(const path of paths){
   const rel=folder+'/'+path;
   if(!await isThere(rel.slice(0,rel.lastIndexOf('/'))))continue;
   const info=await lookAt(join(workDir,rel));
   if(!info)continue;
   if(!info.isFile())throw blocked(rel);
   existing.push(path);
  }
  return {existing,newDirs};
 }

 /** Finishes an import: every kept file must be there in full; the staged tree is checked once more and goes to its place. */
 async commit(id:string,input:unknown):Promise<ProjectImportStatus>{
  const {onConflict}=ProjectImportCommit.parse(input??{}),item=this.item(id);
  return this.turn(item,async()=>{
   const kept=item.files.filter(file=>!file.dropped),missing=kept.filter(file=>file.received!==file.size);
   if(missing.length)throw new AppError('incomplete','아직 다 받지 못한 파일이 '+missing.length+'개 있습니다.',409,true,{missing:missing.length});
   if(!kept.length){await this.discard(item,'failed');throw new AppError('invalid_input','올릴 파일이 남지 않았습니다. 모두 제외되었습니다.',422,false,{dropped:item.dropped});}
   item.state='committing';
   try{
    for(const file of kept)if(file.size===0&&!file.made){await this.append(item,file,Buffer.alloc(0));file.made=true;}
    await this.verifyTree(item,kept);
    const journal=item.projectId?await this.merge(item,kept,onConflict):await this.move(item,kept);
    this.active.delete(id);
    await this.removeStaging(id).catch(error=>this.options.onError?.(error));
    await this.note('project.import.committed',{importId:id,name:item.name,onConflict,...journal.result});
    await this.pruneJournals().catch(error=>this.options.onError?.(error));
    return finished(journal);
   }catch(error){
    // Nothing of it is in the project, and what was sent is still here: the owner may decide again, free some space, or cancel.
    if(this.active.get(id)===item)item.state='receiving';
    throw isDiskFull(error)?diskFull():error;
   }
  });
 }
 /** Every entry below the staged tree is a folder or a regular single-link file this import expects, with the size it announced. */
 private async verifyTree(item:Staged,kept:readonly StagedFile[]):Promise<void>{
  const expected=new Map(kept.map(file=>[file.path,file.size]));
  let seen=0;
  const walk=async(dir:string,rel:string):Promise<void>=>{
   for(const name of await readdir(dir)){
    const path=join(dir,name),relative=(rel?rel+'/'+name:name).normalize('NFC'),info=await lstat(path);
    if(info.isDirectory()&&item.dirs.has(relative)){await chmod(path,0o755);await walk(path,relative);continue;}
    if(!info.isFile()||info.nlink!==1||expected.get(relative)!==info.size)throw new AppError('unsafe_path','올린 적 없는 항목이거나 크기가 다릅니다: '+relative,409);
    // Plain data: no file of an import is executable.
    await chmod(path,0o644);
    seen++;
   }
  };
  await walk(item.filesDir,'');
  if(seen!==expected.size)throw new AppError('unsafe_path','받은 파일 수가 목록과 다릅니다.',409);
 }

 /** A new project's folder: the whole tree in one rename. */
 private async move(item:Staged,kept:readonly StagedFile[]):Promise<Journal>{
  await this.outsideRepository();
  const path=await this.reserve(item.name);
  const result:ProjectImportResult={path,projectId:null,written:kept.length,replaced:0,skipped:0,bytes:kept.reduce((sum,file)=>sum+file.size,0),dropped:{...item.dropped}};
  const journal:Journal={id:item.id,name:item.name,pid:process.pid,at:this.now(),state:'moving',result};
  try{
   // First the journal: a crash between the two steps leaves an empty reserved folder the next start removes.
   await this.writeJournal(journal);
   await chmod(item.filesDir,0o755);
   await moveTree(item.filesDir,path,join(this.targetRoot,parkedName(item.id)));
  }catch(error){
   await rmdir(path).catch(()=>undefined);
   await this.dropJournal(item.id);
   throw error;
  }
  const done:Journal={...journal,state:'committed'};
  // The folder is there: a journal that could not be finished now is finished by the next start (settle).
  await this.writeJournal(done).catch(error=>this.options.onError?.(error));
  return done;
 }
 /** A folder name nothing has yet (compared without case, as the Mac file system does), reserved by an exclusive mkdir. */
 private async reserve(name:string):Promise<string>{
  const base=importDirName(name),taken=new Set((await readdir(this.targetRoot)).map(importPathKey));
  for(let n=1;n<10_000;n++){
   const candidate=n===1?base:base+'-'+n,path=join(this.targetRoot,candidate);
   if(taken.has(importPathKey(candidate)))continue;
   try{await mkdir(path,{mode:0o755});return path;}
   catch(error){if(errno(error)!=='EEXIST')throw error;}
  }
  throw new AppError('conflict','새 폴더 이름을 정하지 못했습니다.',409);
 }

 /** Into a folder of an existing project: hard links of the staged files, taken back as a whole when one of them fails. */
 private async merge(item:Staged,kept:readonly StagedFile[],onConflict:ProjectImportOnConflict):Promise<Journal>{
  const workDir=await this.projectFolder(item.projectId!),folder=item.folder!;
  const {existing,newDirs}=await this.survey(workDir,folder,kept.map(file=>file.path)),old=new Set(existing);
  if(existing.length&&onConflict==='refuse')throw conflict(existing);
  const put=kept.filter(file=>onConflict==='overwrite'||!old.has(file.path));
  // Links need one file system: from another one the tree is copied next to the target first, under this import's own hidden name.
  const parked=(await stat(item.dir)).dev===(await stat(workDir)).dev?null:join(workDir,parkedName(item.id)),base=parked??item.dir;
  const result:ProjectImportResult={path:join(workDir,folder),projectId:item.projectId,written:put.length,replaced:put.filter(file=>old.has(file.path)).length,skipped:kept.length-put.length,
   bytes:put.reduce((sum,file)=>sum+file.size,0),dropped:{...item.dropped}};
  const done:Journal={id:item.id,name:item.name,pid:process.pid,at:this.now(),state:'committed',result};
  const files=put.map(file=>({path:file.path,replaces:old.has(file.path)})),journal:Journal={...done,state:'merging',workDir,base,newDirs,files};
  await this.writeJournal(journal);
  try{
   if(parked){await mkdir(parked,{mode:0o700});await cp(item.filesDir,join(parked,'files'),{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});}
   for(const dir of newDirs)await mkdir(join(workDir,dir),{mode:0o755}).catch(error=>{if(errno(error)!=='EEXIST')throw error;});
   const place=this.options.linkFile??link;
   for(const file of files){
    const from=join(base,'files',file.path),to=join(workDir,folder,file.path);
    await stillInside(workDir,to);
    if(!file.replaces){
     await place(from,to).catch(error=>{throw errno(error)==='EEXIST'?conflict([file.path]):error;});
     continue;
    }
    const before=await lstat(to);
    if(!before.isFile())throw new AppError('unsafe_path','올리는 중 프로젝트의 파일이 바뀌었습니다: '+file.path,409);
    // The file that was there is kept aside until the end, and its permissions stay (a script remains one).
    const aside=join(base,'replaced',file.path),next=join(dirname(to),parkedName(item.id));
    await mkdir(dirname(aside),{recursive:true,mode:0o700});
    await link(to,aside);
    await chmod(from,before.mode&0o777);
    await place(from,next);
    await rename(next,to);
   }
   await this.writeJournal(done);
  }catch(error){
   try{await this.takeBack(journal);}
   catch(failure){
    // Journal and staging stay: the next start tries again, and the files kept aside are not lost.
    this.active.delete(item.id);
    this.options.onError?.(failure);
    throw new AppError('import_incomplete','올리기를 되돌리지 못했습니다. AgentOS를 다시 시작하면 이어서 되돌립니다.',500);
   }
   await this.dropJournal(item.id);
   if(['EPERM','ENOTSUP','EOPNOTSUPP','EXDEV'].includes(errno(error)??''))throw new AppError('unsupported','이 프로젝트 폴더에는 파일을 넣을 수 없습니다. 폴더 권한이나 디스크 형식을 확인하세요.',409);
   throw error;
  }
  if(parked)await rm(parked,{recursive:true,force:true}).catch(failure=>this.options.onError?.(failure));
  return done;
 }
 /** Undoes a merge as far as it came. Only what is still the import's own file is removed; a file changed since stays. */
 private async takeBack(journal:Journal):Promise<void>{
  const {workDir,base,files,newDirs}=journal;
  if(!workDir||!base||!files||!newDirs)return;
  for(const file of files){
   const to=join(journal.result.path,file.path);
   if(!await stillInside(workDir,to).then(()=>true,()=>false))continue;
   const ours=await lookAt(join(base,'files',file.path));
   const isOurs=async(path:string)=>{const info=await lookAt(path);return Boolean(info&&ours&&info.ino===ours.ino&&info.dev===ours.dev);};
   if(!file.replaces){if(await isOurs(to))await unlink(to);continue;}
   const next=join(dirname(to),parkedName(journal.id)),aside=join(base,'replaced',file.path);
   if(await isOurs(next))await unlink(next);
   if(await isOurs(to)&&await lookAt(aside))await rename(aside,to);
  }
  // Folders this commit made, unless something else is in them by now.
  for(const dir of [...newDirs].reverse())await rmdir(join(workDir,dir)).catch(()=>undefined);
  await rm(basename(base)===parkedName(journal.id)?base:join(base,'replaced'),{recursive:true,force:true});
 }

 /** Cancels an unfinished import and removes its staging. A finished one is not touched by this. */
 async cancel(id:string):Promise<{cancelled:true}>{
  const item=this.item(id);
  if(item.state==='committing')throw new AppError('conflict','마무리하는 중이라 취소할 수 없습니다.',409);
  await this.end(item,'cancelled');
  return {cancelled:true};
 }
 /** After what is being written now; whatever still waited finds nothing. */
 private end(item:Staged,reason:'cancelled'|'expired'|'closed'):Promise<void>{return this.serial(item,async()=>{if(this.active.get(item.id)===item)await this.discard(item,reason);});}
 private async discard(item:Staged,reason:'cancelled'|'failed'|'expired'|'closed'):Promise<void>{
  this.active.delete(item.id);
  await this.removeStaging(item.id);
  await this.note('project.import.discarded',{importId:item.id,name:item.name,projectId:item.projectId,reason});
 }
 /** Removes one staging folder, and only when it is a real folder named by an import id that holds this service's marker for that id. */
 private async removeStaging(id:string,leftover=false):Promise<boolean>{
  if(!uuidPattern.test(id))return false;
  const dir=join(this.stagingRoot,id);
  try{
   if(!(await lstat(dir)).isDirectory())return false;
   const marker=JSON.parse(await readFile(join(dir,markerName),'utf8')) as {kind?:unknown;id?:unknown;pid?:unknown;createdAt?:unknown};
   if(marker.kind!==markerKind||marker.id!==id)return false;
   // Another Control's import (an update in progress); none lives past maxAgeMs, whatever process has that number by then.
   if(leftover&&alive(marker.pid)&&this.now()-Number(marker.createdAt)<this.limit('maxAgeMs'))return true;
  }catch{return false;}
  await rm(dir,{recursive:true,force:true});
  return true;
 }
 /** Unfinished imports that went quiet or grew too old (a closed tab, a lost connection). */
 async sweepIdle():Promise<number>{
  const now=this.now();
  let removed=0;
  for(const item of [...this.active.values()]){
   if(item.state!=='receiving'||now-item.touchedAt<this.limit('idleMs')&&now-item.createdAt<this.limit('maxAgeMs'))continue;
   await this.end(item,'expired');
   removed++;
  }
  return removed;
 }
 /** At start: first the commits that never finished, then the staging folders. Nothing of a Control that still runs is touched. */
 private async sweepLeftovers():Promise<void>{
  const keep=new Set<string>();
  for(const id of await this.journalIds()){
   keep.add(id);
   try{
    const journal=await this.readJournal(id);
    if(journal&&journal.state!=='committed'){
     if(alive(journal.pid)&&this.now()-journal.at<this.limit('maxAgeMs'))continue;
     await this.settle(journal);
    }
    keep.delete(id);
   }catch(error){this.options.onError?.(error);}
  }
  await this.pruneJournals();
  for(const name of await readdir(this.stagingRoot)){
   if(keep.has(name))continue;
   if(!await this.removeStaging(name,true))this.options.onError?.(new Error('Project import staging holds an entry that is not ours and was left alone: '+name));
  }
 }
 private async settle(journal:Journal):Promise<void>{
  if(journal.state==='merging'){
   await this.takeBack(journal);
   await this.dropJournal(journal.id);
   await this.note('project.import.discarded',{importId:journal.id,name:journal.name,projectId:journal.result.projectId,reason:'interrupted'});
   return;
  }
  // A copy across file systems that was cut short lies under this import's own hidden name.
  await rm(join(this.targetRoot,parkedName(journal.id)),{recursive:true,force:true});
  // The move is one rename: a folder with anything in it arrived whole. An empty one was only reserved (an import has files).
  if(await readdir(journal.result.path).then(items=>items.length>0,()=>false)){await this.writeJournal({...journal,state:'committed'});return;}
  await rmdir(journal.result.path).catch(()=>undefined);
  await this.dropJournal(journal.id);
 }

 private journalPath(id:string){return join(this.journalDir,id+'.json');}
 private async journalIds(){return (await readdir(this.journalDir)).filter(name=>name.endsWith('.json')).map(name=>name.slice(0,-5)).filter(id=>uuidPattern.test(id));}
 private async writeJournal(journal:Journal):Promise<void>{
  const path=this.journalPath(journal.id),temporary=path+'.tmp';
  await writeFile(temporary,JSON.stringify(journal),{mode:0o600,flush:true});
  await rename(temporary,path);
 }
 private async dropJournal(id:string){await rm(this.journalPath(id),{force:true});}
 private async readJournal(id:string):Promise<Journal|null>{
  if(!uuidPattern.test(id))return null;
  const text=await readFile(this.journalPath(id),'utf8').catch(error=>{if(errno(error)==='ENOENT')return null;throw error;});
  if(text===null)return null;
  const journal=Journal.parse(JSON.parse(text));
  if(journal.id!==id)throw new Error('Project import journal names another import: '+id);
  return journal;
 }
 private async pruneJournals():Promise<void>{
  for(const id of await this.journalIds()){
   const journal=await this.readJournal(id).catch(()=>null);
   if(journal?.state==='committed'&&this.now()-journal.at>=this.limit('keepRecordMs'))await this.dropJournal(id);
  }
 }
}

/** The work folder of a project, from the projects table. */
export const importProjectFolder=(db:Pick<Database,'sql'>)=>async(id:string):Promise<ImportProjectFolder|null>=>{
 const [row]=await db.sql`SELECT work_dir,state FROM projects WHERE id=${id}`;
 return row?{workDir:String(row.work_dir),archived:row.state==='archived'}:null;
};

/** The picked folder's own name inside a project: one safe segment that is not a secret or version-control folder. */
function folderName(name:string):string{
 const checked=checkImportPath(name);
 if(!checked.ok||checked.path.includes('/')||importLeftOut(checked.path+'/x',{includeDependencies:true,includeBuild:true}))throw new AppError('unsafe_path','이 이름의 폴더는 올릴 수 없습니다: '+name,422);
 return checked.path;
}
const finished=(journal:Journal):ProjectImportStatus=>({id:journal.id,name:journal.name,state:'committed',expiresAt:null,files:{expected:journal.result.written,complete:journal.result.written},
 bytes:{expected:journal.result.bytes,received:journal.result.bytes},dropped:journal.result.dropped,result:journal.result});
/** The folder a file goes to is still a real place inside the project (no link was put on the way since the survey). */
async function stillInside(workDir:string,path:string):Promise<void>{
 if(!pathInside(workDir,await realpath(dirname(path))))throw new AppError('unsafe_path','올리는 중 프로젝트의 폴더가 바뀌었습니다: '+dirname(path),409);
}
async function freeBytesOf(path:string):Promise<number>{const info=await statfs(path);return Number(info.bavail)*Number(info.bsize);}

/**
 * Moves the staged tree onto the (empty, reserved) target folder in one rename, which fails when anything is in there. From another
 * file system it is copied to `parked` beside the target first, so the target is only ever empty or whole.
 */
async function moveTree(from:string,to:string,parked:string):Promise<void>{
 try{await rename(from,to);}
 catch(error){
  if(errno(error)!=='EXDEV')throw error;
  try{
   await cp(from,parked,{recursive:true,force:false,errorOnExist:true,verbatimSymlinks:true});
   await rename(parked,to);
  }catch(failure){await rm(parked,{recursive:true,force:true}).catch(()=>undefined);throw failure;}
 }
}
