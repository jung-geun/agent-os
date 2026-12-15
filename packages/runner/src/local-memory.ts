import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, open, realpath, lstat, rename, unlink, type FileHandle } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, MemoryLocalWrite } from '@agent-os/contracts';
import { sha256 } from '@agent-os/contracts/security';

const MemoryPath=z.string().regex(/^(MEMORY|[0-9]{4}-[0-9]{2}-[0-9]{2})\.md$/).refine(path=>{if(path==='MEMORY.md')return true;const date=new Date(path.slice(0,-3)+'T00:00:00.000Z');return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===path.slice(0,-3);},'Invalid memory date');
const Read=z.object({path:MemoryPath.default('MEMORY.md')}).strict();
const Write=MemoryLocalWrite.extend({path:MemoryPath,expected_revision:z.string().regex(/^[a-f0-9]{64}$/).nullable()});
const maxBytes=1024*1024;

/** Instantiate once per runner; every session of this agent uses this same work volume. */
export class LocalMemory {
 private serial:Promise<void>=Promise.resolve();
 constructor(readonly workDir:string,readonly agentId:string){z.uuid().parse(agentId);}
 private authorize(requestingAgentId:string):void{if(requestingAgentId!==this.agentId)throw new AppError('forbidden','Private Markdown memory belongs to a different agent',403);}
 private async directory():Promise<FileHandle>{
  const root=resolve(this.workDir),actual=await realpath(root);
  if(actual!==root)throw new AppError('forbidden','Work root may not contain symlinks',403);
  const path=join(root,'memory');await mkdir(path,{recursive:true,mode:0o700});
  const stat=await lstat(path);if(stat.isSymbolicLink()||!stat.isDirectory()||!(await realpath(path)).startsWith(root+sep))throw new AppError('forbidden','Private memory directory must remain inside this work volume',403);
  return open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 }
 private path(directory:FileHandle,name:string):string{
  // The pinned Linux runner resolves through the held directory inode, not an attacker-swappable parent path.
  if(process.platform!=='linux')throw new AppError('runtime_unavailable','Private memory filesystem operations require the Linux runner',503);
  return '/proc/self/fd/'+directory.fd+'/'+name;
 }
 private async bytes(directory:FileHandle,path:string):Promise<Buffer|null>{
  let file:FileHandle;try{file=await open(this.path(directory,path),constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}
  try{const stat=await file.stat();if(!stat.isFile()||stat.nlink!==1)throw new AppError('forbidden','Memory must be an unlinked-safe regular file',403);if(stat.size>maxBytes)throw new AppError('invalid_input','Private memory exceeds 1 MiB');const buffer=Buffer.alloc(maxBytes+1);let length=0;while(length<buffer.length){const read=await file.read(buffer,length,buffer.length-length,null);if(read.bytesRead===0)break;length+=read.bytesRead;}if(length>maxBytes)throw new AppError('invalid_input','Private memory exceeds 1 MiB');return buffer.subarray(0,length);}finally{await file.close();}
 }
 private async lock(directory:FileHandle):Promise<FileHandle>{
  // Never unlink this stable inode: each writer opens its own file description.
  // flock(1) locks the inherited description, which stays held by our descriptor
  // after the helper exits and is released by the kernel even on SIGKILL.
  const path=this.path(directory,'.write.lock');
  const file=await open(path,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  try{
   const stat=await file.stat();
   if(!stat.isFile()||stat.nlink!==1)throw new AppError('forbidden','Private memory lock must be a regular single-link file',403);
   const locked=Promise.withResolvers<void>();
   const child=spawn('/usr/bin/flock',['--exclusive','--nonblock','--conflict-exit-code','75','3'],{stdio:['ignore','ignore','ignore',file.fd],shell:false});
   child.once('error',locked.reject);
   child.once('close',code=>{
    if(code===0)locked.resolve();
    else if(code===75)locked.reject(new AppError('revision_conflict','Another private memory writer is active',409));
    else locked.reject(new AppError('runtime_unavailable','Private memory kernel lock could not be acquired',503));
   });
   await locked.promise;
   const current=await lstat(path);
   if(current.dev!==stat.dev||current.ino!==stat.ino||current.nlink!==1)throw new AppError('revision_conflict','Private memory lock inode changed during acquisition',409);
   return file;
  }catch(error){await file.close();throw error;}
 }
 async read(requestingAgentId:string,input:unknown={}):Promise<{path:string;content:string;revision:string|null}>{
  this.authorize(requestingAgentId);const {path}=Read.parse(input);await this.serial;const directory=await this.directory();
  try{const bytes=await this.bytes(directory,path);return {path,content:bytes?.toString('utf8')??'',revision:bytes?sha256(bytes):null};}finally{await directory.close();}
 }
 async write(requestingAgentId:string,input:unknown,assertActive?:()=>void):Promise<{path:string;revision:string;bytes:number}>{
  this.authorize(requestingAgentId);const request=Write.parse(input),content=Buffer.from(request.content,'utf8');if(content.length>maxBytes)throw new AppError('invalid_input','Private memory exceeds 1 MiB');
  const previous=this.serial,{promise,resolve:release}=Promise.withResolvers<void>();this.serial=promise;await previous;
  let directory:FileHandle|undefined,lock:FileHandle|undefined,temporary:string|undefined;
  try{
   assertActive?.();directory=await this.directory();
   assertActive?.();lock=await this.lock(directory);
   const existing=await this.bytes(directory,request.path),current=existing?sha256(existing):null;
   if(current!==request.expected_revision)throw new AppError('revision_conflict','Private memory raw-byte revision has changed',409);
   assertActive?.();
   temporary='.memory-'+randomUUID();const file=await open(this.path(directory,temporary),constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);
   try{await file.writeFile(content);await file.sync();}finally{await file.close();}
   assertActive?.();
   await rename(this.path(directory,temporary),this.path(directory,request.path));temporary=undefined;await directory.sync();
   return {path:request.path,revision:sha256(content),bytes:content.length};
  }finally{
   try{
    if(directory&&temporary)await unlink(this.path(directory,temporary));
   }finally{
    try{await lock?.close();}
    finally{
     try{await directory?.close();}
     finally{release();}
    }
   }
  }
 }
 async initialContext(requestingAgentId:string):Promise<{content:string;revision:string|null;truncated:boolean}>{
  const result=await this.read(requestingAgentId,{path:'MEMORY.md'}),bytes=Buffer.from(result.content,'utf8');let end=Math.min(bytes.length,16*1024);
  // Do not expose a replacement character by cutting a multi-byte UTF-8 code point.
  while(end>0&&end<bytes.length&&(bytes[end]!&0xc0)===0x80)end--;
  return {content:bytes.subarray(0,end).toString('utf8'),revision:result.revision,truncated:end<bytes.length};
 }
 async invoke(name:string,input:unknown,requestingAgentId:string,assertActive?:()=>void):Promise<unknown>{
  if(name==='memory_local_read')return this.read(requestingAgentId,input);
  if(name==='memory_local_write')return this.write(requestingAgentId,input,assertActive);
  throw new AppError('not_found','Unknown private memory tool',404);
 }
}
