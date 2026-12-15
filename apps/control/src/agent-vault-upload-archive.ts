import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,sep} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {
 agentVaultArchiveLimits,agentVaultDatabaseFiles,agentVaultUnreadableReason,agentVaultUploadLayout,AgentVaultArchiveFinish,AgentVaultArchivePiece,AgentVaultArchiveStart,AgentVaultUploadFromPath,AgentVaultUploadSkipped,agentVaultUploadLimits,agentVaultUploadSkip,AgentVaultUploadApply,AgentVaultUploadBatch,AgentVaultUploadChunk,AgentVaultUploadOptions,AgentVaultUploadStart,
 type AgentVaultArchiveFormat,type AgentVaultConflictChoice,type AgentVaultFolderScan,type AgentVaultUploadAction,type AgentVaultUploadConflict,type AgentVaultUploadGroup,type AgentVaultUploadItem,type AgentVaultUploadJob,type AgentVaultUploadOutcome,type AgentVaultUploadPlan,type AgentVaultUploadResult,type AgentVaultUploadSession,
} from '@agent-os/contracts/agent-vault';
import type {z} from 'zod';
import {agentProject,isCredentialRefusal,stripFrontmatter,stripKindLine,type AgentVault} from './native-memory.ts';
import {importTag,skillSecretDetector} from './agent-vault-import.ts';
import {listArchive,sniffArchive,walkArchive} from './agent-vault-archive.ts';
import {frontmatterOf,sha,normalized,projectId,logKinds,maxItemsShown,maxContentChars,maxDatabaseRows,folderSlug,titleOf,day,prefixKey,mappingKey,vacuumInto,readDatabase,type Row,type Options,type StagedFile,type Session,type Operation,type Planned,type KnownMemories,type DatabaseRow} from './agent-vault-upload.ts';
import {maxConflictsShown,planReuseMs,databasePath,databaseWal,vaultAreas,message,reasonKey,type ApplyInput,type ArchiveState,type ConflictInfo,type Existing,type JobEntry,type Progress,type DocOperation,type Classified} from './agent-vault-upload-shared.ts';

/** A session that receives one archive (tar.gz, tar or zip) in pieces; Control unpacks it when it is complete. */
export async function archiveStart_(this:any,raw:unknown):Promise<AgentVaultUploadSession>{
 const input=AgentVaultArchiveStart.parse(raw);await this.sweep();
 this.roomForSession();
 const session=this.newSession(input.name?.trim()||null,null,{files:0,bytes:0});
 session.archive={format:input.format,file:join(session.dir,'archive.bin'),received:0,declared:input.bytes??null,extracted:false};
 await mkdir(join(session.dir,'files'),{recursive:true,mode:0o700});
 await writeFile(session.archive.file,Buffer.alloc(0),{mode:0o600});
 this.sessions.set(session.id,session);
 return this.view(session);
}

export function archiveOf_(this:any,session:Session):ArchiveState{
 if(!session.archive)throw new AppError('conflict','이 가져오기는 압축 파일로 올리는 가져오기가 아닙니다.',409);
 return session.archive;
}

/** The next piece of the archive (base64, at most pieceBytes), at exactly the offset received so far. */
export async function archivePiece_(this:any,id:string,raw:unknown):Promise<AgentVaultUploadSession>{
 const session=this.session(id),input=AgentVaultArchivePiece.parse(raw),archive=this.archiveOf(session);
 if(archive.extracted||session.state!=='uploading')throw new AppError('conflict','이 가져오기는 더 이상 조각을 받지 않습니다.',409);
 if(session.busy)throw new AppError('conflict','앞 조각을 아직 저장하는 중입니다. 조각은 하나씩 보내세요.',409,true);
 const data=Buffer.from(input.data,'base64');
 if(!data.length||data.length>agentVaultArchiveLimits.pieceBytes)throw new AppError('invalid_input','조각 크기가 올바르지 않습니다 (최대 640KB).',422);
 if(input.offset!==archive.received)throw new AppError('conflict','압축 파일 조각의 순서가 맞지 않습니다.',409,false,{expectedOffset:archive.received});
 if(archive.received+data.length>(archive.declared??agentVaultArchiveLimits.archiveBytes))throw new AppError('invalid_input',archive.declared?'처음에 알린 압축 파일 크기보다 많은 바이트입니다.':'압축 파일이 200MB를 넘습니다. 하위 폴더를 나누어 가져오세요.',422);
 session.busy=true;
 try{
  const handle=await open(archive.file,'r+');
  try{await handle.write(data,0,data.length,input.offset);}finally{await handle.close();}
  archive.received+=data.length;
 }finally{session.busy=false;}
 return this.view(session);
}

/** One whole file of an archive, staged with exactly the per-chunk rules of a folder upload. */
export async function receiveWhole_(this:any,session:Session,path:string,data:Buffer,lastModified:number|null){
 const step=agentVaultUploadLimits.chunkBytes;
 for(let offset=0;offset===0||offset<data.length;offset+=step)
  await this.receive(session,{path,offset,total:data.length,data:'',...lastModified!==null?{lastModified}:{}},data.subarray(offset,offset+step));
}

export async function archiveExtract_(this:any,id:string,raw:unknown):Promise<AgentVaultFolderScan>{
 const session=this.session(id),{bytes}=AgentVaultArchiveFinish.parse(raw),archive=this.archiveOf(session);
 if(archive.extracted)throw new AppError('conflict','이미 푼 압축 파일입니다.',409);
 if(session.busy)throw new AppError('conflict','압축 파일을 아직 받는 중입니다.',409);
 if(bytes!==archive.received||archive.declared!==null&&archive.declared!==bytes)
  throw new AppError('conflict','압축 파일이 다 올라오지 않았습니다 ('+archive.received.toLocaleString()+'/'+bytes.toLocaleString()+' 바이트).',409,false,{received:archive.received});
 session.busy=true;
 const skipped=new Map<string,{count:number;examples:string[]}>();
 const skip=(reason:string,path:string)=>{const entry=skipped.get(reason);if(entry){entry.count++;if(entry.examples.length<3)entry.examples.push(path);}else skipped.set(reason,{count:1,examples:[path]});};
 try{
  const format=await sniffArchive(archive.file);
  if(!format)throw new AppError('invalid_input','압축 파일 형식을 알아보지 못했습니다. .zip, .tar.gz(.tgz), .tar 파일만 풀 수 있습니다.',422);
  archive.format=format;
  const listed=await listArchive(archive.file,format);
  const mac=(name:string)=>name==='__MACOSX'||name.startsWith('__MACOSX/');
  const names=listed.filter(entry=>entry.type==='file'&&entry.name&&!mac(entry.name)).map(entry=>entry.name);
  const top=names[0]?.split('/')[0];
  const prefix=top&&!vaultAreas.has(top)&&names.every(name=>name.startsWith(top+'/'))?top+'/':'';
  if(prefix&&!session.name)session.name=top!;
  const pathOf=(name:string)=>prefix&&name.startsWith(prefix)?name.slice(prefix.length):name;
  const wanted=new Map<string,string>(),seen=new Set<string>();
  let scanned=0,files=0,total=0,hasDatabase=false;
  for(const entry of listed){
   if(!entry.name||entry.type==='directory')continue;
   scanned++;
   const path=pathOf(entry.name);
   if(mac(entry.name)){skip('macOS 압축 부산물(__MACOSX)',entry.name);continue;}
   if(entry.type==='symlink'){skip('심볼릭 링크(따라가지 않음)',path);continue;}
   if(entry.type==='hardlink'){skip('하드 링크(풀지 않음)',path);continue;}
   if(entry.type==='other'){skip('장치·특수 파일(풀지 않음)',path);continue;}
   const folded=path.normalize('NFC').toLowerCase();
   if(seen.has(folded)){skip('압축 파일에 같은 경로가 두 번 있음',path);continue;}
   // The -wal of the vault database is never staged, but it makes the database copy consistent.
   if(path===databaseWal&&entry.size<=agentVaultUploadLimits.databaseBytes){seen.add(folded);wanted.set(entry.name,path);continue;}
   const reason=agentVaultUploadSkip(path,entry.size);
   if(reason){skip(reason,path);continue;}
   seen.add(folded);wanted.set(entry.name,path);
   if(path===databasePath)hasDatabase=true;else{files++;total+=entry.size;}
  }
  if(files+(hasDatabase?1:0)>agentVaultUploadLimits.files)throw new AppError('invalid_input','올릴 파일이 '+(files+(hasDatabase?1:0)).toLocaleString()+'개라 한 번에 가져올 수 있는 '+agentVaultUploadLimits.files.toLocaleString()+'개를 넘습니다. 하위 폴더를 나누어 가져오세요.',422);
  if(total>agentVaultUploadLimits.totalBytes)throw new AppError('invalid_input','올릴 파일이 합계 '+(total/1024/1024).toFixed(1)+'MB라 한도 200MB를 넘습니다. 하위 폴더를 나누어 가져오세요.',422);
  session.expected={files,bytes:total};
  const scratch=join(session.dir,'database'),taken=new Set<string>();
  await walkArchive(archive.file,format,{
   want:entry=>wanted.has(entry.name)&&!taken.has(entry.name),
   visit:async(entry,data)=>{
    if(!data)return;
    taken.add(entry.name);
    const path=wanted.get(entry.name)!;
    if(path===databasePath||path===databaseWal){await mkdir(scratch,{recursive:true,mode:0o700});await writeFile(join(scratch,path===databasePath?'memory.db':'memory.db-wal'),data,{mode:0o600});return;}
    try{await this.receiveWhole(session,path,data,entry.mtime);}
    catch(error){if(!(error instanceof AppError))throw error;await this.forget(session,path);skip('풀지 못한 파일',path);}
   },
  });
  let database:AgentVaultFolderScan['database']='missing',databaseNote:string|null=null;
  session.expected={files:session.files.size,bytes:session.bytes};
  if(hasDatabase&&taken.has([...wanted].find(([,path])=>path===databasePath)![0])){
   const target=join(session.dir,'files',databasePath);
   try{
    await vacuumInto(join(scratch,'memory.db'),target);
    const size=(await stat(target)).size;
    session.files.set(databasePath,{total:size,received:size,lastModified:null,done:true});session.folded.add(databasePath);session.completed++;session.bytes+=size;
    session.expected={files:session.files.size,bytes:session.bytes};
    database='copied';
   }catch(error){
    database='failed';skip('기억 데이터베이스를 복사하지 못함',databasePath);
    databaseNote='기억 데이터베이스(memory.db)를 열지 못했습니다: '+message(error).slice(0,200)+'. 기억(memories)은 가져오지 않습니다.';
   }
  }else if(skipped.has('64MB를 넘는 데이터베이스')){database='skipped';databaseNote='memory.db가 64MB를 넘어 가져오지 않습니다. 기억(memories)은 가져오지 않습니다.';}
  await rm(scratch,{recursive:true,force:true});
  await rm(archive.file,{force:true});
  archive.extracted=true;
  if(!session.files.size)throw new AppError('invalid_input','압축 파일에 가져올 수 있는 Markdown·JSON 파일이 없습니다.',422);
  return {session:this.view(session),root:session.name??'압축 파일',scanned,uploaded:session.files.size,bytes:session.bytes,
   skipped:[...skipped].map(([reason,{count,examples}])=>({reason,count,examples})).sort((a,b)=>b.count-a.count),database,databaseNote};
 }catch(error){
  session.busy=false;await this.drop(session);
  throw error;
 }finally{session.busy=false;}
}

