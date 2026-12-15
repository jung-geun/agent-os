import {constants} from 'node:fs';
import {mkdir,open,realpath,rename,unlink,type FileHandle} from 'node:fs/promises';
import {resolve,join,sep} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {AppError} from '@agent-os/contracts';
import {atomicJson,privateJson} from './storage.ts';
export type ArtifactSnapshot={opaqueId:string;runId:string;sha256:string;size:number;mediaType:string;name:string};
export class ArtifactStore{
 constructor(readonly workDir:string,readonly stateDir:string,readonly maxFileBytes=64*1024*1024,readonly maxRunBytes=256*1024*1024){}
 private directory(){return join(this.stateDir,'runner','artifacts');}
 async publish(runId:string,input:{path:string;media_type?:string}):Promise<ArtifactSnapshot>{
  if(typeof input.path!=='string'||!input.path||input.media_type&&(!/^[\w.+-]+\/[\w.+-]+$/.test(input.media_type)))throw new AppError('invalid_input','Invalid artifact path or media type');
  const root=await realpath(this.workDir),source=resolve(root,input.path);if(!source.startsWith(root+sep)||source.startsWith(resolve(this.stateDir)+sep))throw new AppError('forbidden','Artifact source must be a workspace file outside private runner state',403);
  // Hold each directory inode while resolving its next component; symlink swaps cannot redirect traversal.
  const parts=source.slice(root.length+1).split(sep);let dir=await open(root,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  let file:FileHandle|undefined;
  try{for(const part of parts.slice(0,-1)){const next=await open('/proc/self/fd/'+dir.fd+'/'+part,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);await dir.close();dir=next;}file=await open('/proc/self/fd/'+dir.fd+'/'+parts.at(-1),constants.O_RDONLY|constants.O_NOFOLLOW);const before=await file.stat();if(!before.isFile()||before.nlink!==1||before.size>this.maxFileBytes)throw new AppError('invalid_input','Artifact must be a single-link regular file within the size limit');
   const directory=this.directory();await mkdir(directory,{recursive:true,mode:0o700});const opaqueId=randomUUID(),temporary=join(directory,opaqueId+'.partial'),destination=join(directory,opaqueId+'.data');const target=await open(temporary,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600);let size=0;const hash=createHash('sha256');
   try{const buffer=Buffer.alloc(64*1024);for(;;){const {bytesRead}=await file.read(buffer,0,buffer.length,null);if(!bytesRead)break;size+=bytesRead;if(size>this.maxFileBytes)throw new AppError('invalid_input','Artifact exceeds file quota');const bytes=buffer.subarray(0,bytesRead);hash.update(bytes);await target.writeFile(bytes);}const after=await file.stat();if(before.size!==after.size||before.mtimeMs!==after.mtimeMs||before.ctimeMs!==after.ctimeMs)throw new AppError('revision_conflict','Artifact changed during snapshot',409);await target.sync();}catch(error){await target.close();await unlink(temporary).catch(()=>{});throw error;}await target.close();
   const quotaPath=join(directory,runId+'.quota.json');let used=0;try{used=(await privateJson<{bytes:number}>(quotaPath)).bytes;}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}if(used+size>this.maxRunBytes){await unlink(temporary);throw new AppError('capacity_exceeded','Run artifact quota exceeded',409);}await atomicJson(quotaPath,{bytes:used+size});await rename(temporary,destination);const snapshot={opaqueId,runId,sha256:hash.digest('hex'),size,mediaType:input.media_type??'application/octet-stream',name:parts.at(-1)!};await atomicJson(join(directory,opaqueId+'.json'),snapshot);return snapshot;
  }finally{await file?.close();await dir.close();}
 }
 async get(opaqueId:string){if(!/^[0-9a-f-]{36}$/.test(opaqueId))throw new AppError('not_found','Artifact not found',404);const metadata=await privateJson<ArtifactSnapshot>(join(this.directory(),opaqueId+'.json'));const file=await open(join(this.directory(),opaqueId+'.data'),constants.O_RDONLY|constants.O_NOFOLLOW);const stat=await file.stat();if(!stat.isFile()||stat.size!==metadata.size){await file.close();throw new AppError('revision_conflict','Artifact snapshot integrity failed',409);}return {metadata,file};}
}
