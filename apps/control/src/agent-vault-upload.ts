import {createHash,randomBytes} from 'node:crypto';
import {constants} from 'node:fs';
import {copyFile,lstat,mkdir,mkdtemp,open,readFile,readdir,realpath,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,join,resolve,sep} from 'node:path';
import {AppError} from '@agent-os/contracts';
import {
 agentVaultDatabaseFiles,agentVaultUnreadableReason,agentVaultUploadLayout,AgentVaultUploadFromPath,AgentVaultUploadSkipped,agentVaultUploadLimits,agentVaultUploadSkip,AgentVaultUploadApply,AgentVaultUploadBatch,AgentVaultUploadChunk,AgentVaultUploadOptions,AgentVaultUploadStart,
 type AgentVaultFolderScan,type AgentVaultUploadAction,type AgentVaultUploadItem,type AgentVaultUploadOutcome,type AgentVaultUploadPlan,type AgentVaultUploadResult,type AgentVaultUploadSession,
} from '@agent-os/contracts/agent-vault';
import type {AgentVaultArchiveFormat,AgentVaultUploadJob} from '@agent-os/contracts/agent-vault';
import type {z} from 'zod';
import {agentProject,isCredentialRefusal,stripFrontmatter,stripKindLine,type AgentVault} from './native-memory.ts';
import {importTag,skillSecretDetector} from './agent-vault-import.ts';
import type {ApplyInput,ArchiveState,Classified,ConflictInfo,Existing,JobEntry,Progress} from './agent-vault-upload-shared.ts';
import {archiveStart_,archiveOf_,archivePiece_,receiveWhole_,archiveExtract_} from './agent-vault-upload-archive.ts';
import {job_,jobList_,applyStart_,apply_,startJob_,cachedPlan_,run_} from './agent-vault-upload-jobs.ts';
import {classify_,resolve_} from './agent-vault-upload-plan.ts';

type Row=Record<string,unknown>;
type Options=z.output<typeof AgentVaultUploadOptions>;
/** What the import writes and reads through: the skill's MCP tools, and the vault folder for the backup only. */
export type UploadBackend=Pick<AgentVault,'tool'>&{readonly vaultPath?:string;readonly bundle?:string};

const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
const normalized=(text:string)=>text.normalize('NFC').replace(/\r\n?/g,'\n').trim();
const projectId=/^[a-z0-9][a-z0-9-]*[a-z0-9]$/;
const logKinds=new Set(['qa','work','review','incident']);
const maxItemsShown=2000,maxContentChars=200_000,maxDatabaseRows=20_000;
const folderSlug=(name:string|null)=>(name??'').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'-').replace(/^-+|-+$/g,'').slice(0,48).replace(/-+$/,'')||'imported';
/** `key: value` lines of a note's YAML frontmatter (flat values only). */
export function frontmatterOf(text:string):Record<string,string>{
 const block=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];if(!block)return {};
 const out:Record<string,string>={};
 for(const line of block.split(/\r?\n/)){const match=/^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);if(match)out[match[1]!]=match[2]!.trim().replace(/^["']|["']$/g,'');}
 return out;
}
const titleOf=(text:string,path:string)=>{
 const title=frontmatterOf(text).title||/^#\s+(.+)$/m.exec(stripFrontmatter(text))?.[1]?.trim()||path.split('/').pop()!.replace(/\.(?:md|markdown)$/i,'');
 return title.length>200?title.slice(0,199)+'…':title;
};
const day=(value:string|undefined)=>value&&/^\d{4}-\d{2}-\d{2}/.test(value)?value.slice(0,10):null;

interface StagedFile {total:number;received:number;lastModified:number|null;done:boolean}
interface Session {
 id:string;name:string|null;dir:string;createdAt:number;expiresAt:number;state:AgentVaultUploadSession['state'];
 expected:{files:number;bytes:number};files:Map<string,StagedFile>;folded:Set<string>;bytes:number;busy:boolean;completed:number;skipped:Set<string>;
 archive:ArchiveState|null;
 /** The last dry run (the classification before the owner's conflict choices). */
 classified:Classified|null;
}
/** One write of the plan through the skill's tools. */
type Operation=
 |{type:'doc';path:string;mode:'create'|'replace'|'append';content:string;title:string;expectedHash?:string}
 |{type:'remember';scope:'project'|'global';project:string|null;title:string;content:string;tags:string[]}
 |{type:'log';project:string;kind:string;slug:string;title:string;content:string};
interface Planned extends AgentVaultUploadItem {op:Operation|null;project:string|null;backup:string|null;hash:string|null;conflict?:ConflictInfo}

/**
 * Import of an Agent Vault (or a plain folder of Markdown notes) that the owner uploads from the browser.
 *
 * The files are staged under the AgentOS private temp directory, one folder per upload session, chunk by chunk (sequential
 * offsets, size and count limits, only relative paths: no `..`, absolute paths, NUL or backslashes; hidden files, binaries and
 * node_modules are refused here as in the browser). `plan` is a dry run that changes nothing; `apply` recomputes the plan and runs it
 * only when its id is unchanged, after a backup, and always through the skill's own tools:
 * - Markdown notes are written with `doc_write` (create, replace with the hash they were read with, or append for `user/`), so the
 *   skill keeps its frontmatter, write rules, credential check and search index up to date itself.
 * - Durable memories of the uploaded database (`.agent-vault/memory.db`, read from the staged copy with node:sqlite) and legacy
 *   journal notes (`long-term/`, `logs/` …) become new immutable records with `remember` / `log_write`; their ids are new, so a
 *   memory is matched by content (and by the `import-<hash>` tag an earlier import left), never by id.
 * The skill has no import or reindex command for another vault (its `migrate` reads only legacy notes already inside the vault), so
 * there is nothing to reindex: each write updates the skill's index, and the knowledge graph is invalidated by the caller.
 * Afterwards the skill's read-only `tidy` audit reports broken links and orphan notes.
 */
export class AgentVaultUploads {
 private readonly sessions=new Map<string,Session>();
 private readonly jobs=new Map<string,JobEntry>();
 private swept=false;
 private detector:Promise<(text:string)=>string|null>|undefined;
 private readonly ttlMs:number;
 constructor(private readonly vault:UploadBackend,private readonly options:{stagingDir:string;backupDir:string;/** AgentOS private directories a folder import must never read (the staging and backup folders and the vault itself are always refused). */forbidden?:readonly string[];ttlMs?:number;maxSessions?:number;now?:()=>Date}){this.ttlMs=options.ttlMs??2*60*60*1000;}

 private now(){return this.options.now?.()??new Date();}
 /** Expired sessions lose their staged files; at first use, folders left by an earlier Control process are removed. */
 private async sweep(){
  const now=Date.now();
  for(const session of [...this.sessions.values()])if(session.expiresAt<now&&!session.busy)await this.drop(session);
  for(const [id,entry] of [...this.jobs])if(entry.job.finishedAt&&Date.parse(entry.job.finishedAt)+this.ttlMs<now)this.jobs.delete(id);
  if(this.swept)return;this.swept=true;
  await mkdir(this.options.stagingDir,{recursive:true,mode:0o700});
  for(const name of await readdir(this.options.stagingDir).catch(()=>[] as string[]))if(/^[a-f0-9]{16}$/.test(name)&&!this.sessions.has(name))await rm(join(this.options.stagingDir,name),{recursive:true,force:true});
 }
 private async drop(session:Session){this.sessions.delete(session.id);await rm(session.dir,{recursive:true,force:true});}
 private session(id:string):Session{
  const session=/^[a-f0-9]{16}$/.test(id)?this.sessions.get(id):undefined;
  if(!session||session.expiresAt<Date.now()&&!session.busy)throw new AppError('not_found','가져오기 세션이 없거나 만료되었습니다. 폴더를 다시 골라 처음부터 올리세요.',404);
  return session;
 }
 private view(session:Session):AgentVaultUploadSession{
  const complete=session.completed,received=session.bytes;
  return {id:session.id,name:session.name,createdAt:new Date(session.createdAt).toISOString(),expiresAt:new Date(session.expiresAt).toISOString(),state:session.state,
   expected:session.expected,received:{files:session.files.size,bytes:received,complete},limits:agentVaultUploadLimits,
   archive:session.archive?{format:session.archive.format,bytes:session.archive.received,extracted:session.archive.extracted}:null};
 }
 private newSession(name:string|null,archive:ArchiveState|null,expected:{files:number;bytes:number}):Session{
  const id=randomBytes(8).toString('hex'),now=Date.now();
  return {id,name,dir:join(this.options.stagingDir,id),createdAt:now,expiresAt:now+this.ttlMs,state:'uploading',expected,files:new Map(),folded:new Set(),bytes:0,busy:false,completed:0,skipped:new Set(),archive,classified:null};
 }
 private roomForSession(){
  if(this.sessions.size>=(this.options.maxSessions??3))throw new AppError('conflict','진행 중인 가져오기가 너무 많습니다. 이전 가져오기를 취소하거나 끝낸 뒤 다시 시도하세요.',409);
 }

 async start(raw:unknown):Promise<AgentVaultUploadSession>{
  const input=AgentVaultUploadStart.parse(raw);await this.sweep();
  this.roomForSession();
  const session=this.newSession(input.name?.trim()||null,null,{files:input.files,bytes:input.bytes});
  await mkdir(join(session.dir,'files'),{recursive:true,mode:0o700});
  this.sessions.set(session.id,session);
  return this.view(session);
 }

 private fileUpload(session:Session){
  if(session.archive)throw new AppError('conflict','이 가져오기는 압축 파일 하나로 올립니다. 파일 단위로 보낼 수 없습니다.',409);
 }
 /** One chunk of one file, in order. A file is complete when its received bytes reach its total. */
 async chunk(id:string,raw:unknown):Promise<AgentVaultUploadSession>{
  const session=this.session(id),input=AgentVaultUploadChunk.parse(raw);
  this.fileUpload(session);
  await this.receive(session,input,Buffer.from(input.data,'base64'));
  return this.view(session);
 }

 /**
  * Many chunks in one request (small files whole, big files in chunkBytes pieces), applied in order with exactly the chunk rules.
  * The whole batch is decoded and its size checked before anything is written. When an item is refused, the items before it stay
  * received and the error names the item (`details.item`, `details.accepted`); nothing after it is written.
  */
 async batch(id:string,raw:unknown):Promise<AgentVaultUploadSession>{
  const session=this.session(id),{items}=AgentVaultUploadBatch.parse(raw);
  this.fileUpload(session);
  if(session.state!=='uploading')throw new AppError('conflict','이 가져오기는 더 이상 파일을 받지 않습니다.',409);
  const decoded=items.map(item=>Buffer.from(item.data,'base64'));
  if(decoded.reduce((sum,data)=>sum+data.length,0)>agentVaultUploadLimits.batchBytes)throw new AppError('invalid_input','한 번에 보내는 파일 바이트가 너무 많습니다 (최대 640KB).',422);
  for(const [index,item] of items.entries()){
   try{await this.receive(session,item,decoded[index]!);}
   catch(error){
    if(error instanceof AppError)throw new AppError(error.code,error.message,error.status,error.retryable,{...typeof error.details==='object'&&error.details?error.details:{},item:index,accepted:index,path:item.path});
    throw error;
   }
  }
  return this.view(session);
 }

 /** One chunk of one file: the rules shared by `chunk`, `batch` and the archive unpacking. */
 private async receive(session:Session,input:z.output<typeof AgentVaultUploadChunk>,data:Buffer):Promise<void>{
  if(session.state!=='uploading')throw new AppError('conflict','이 가져오기는 더 이상 파일을 받지 않습니다.',409);
  const skip=agentVaultUploadSkip(input.path,input.total);
  if(skip)throw new AppError('invalid_input',input.path+': '+skip+' — 올릴 수 없는 파일입니다.',422);
  if(data.length>agentVaultUploadLimits.chunkBytes)throw new AppError('invalid_input','조각이 너무 큽니다.',422);
  let file=session.files.get(input.path);
  if(!file){
   if(session.files.size>=session.expected.files)throw new AppError('invalid_input','처음에 알린 파일 수('+session.expected.files+')보다 많은 파일입니다.',422);
   const folded=input.path.normalize('NFC').toLowerCase();
   if(session.folded.has(folded))throw new AppError('invalid_input',input.path+': 대소문자만 다른 경로가 이미 있습니다.',422);
   if(input.offset!==0)throw new AppError('conflict','파일의 첫 조각이 아닙니다.',409,false,{expectedOffset:0});
   file={total:input.total,received:0,lastModified:input.lastModified??null,done:false};
   session.files.set(input.path,file);session.folded.add(folded);
  }
  if(file.total!==input.total)throw new AppError('invalid_input',input.path+': 파일 크기가 조각마다 다릅니다.',422);
  if(input.offset!==file.received)throw new AppError('conflict',input.path+': 조각 순서가 맞지 않습니다.',409,false,{expectedOffset:file.received});
  if(input.offset+data.length>file.total)throw new AppError('invalid_input',input.path+': 파일 크기보다 많은 바이트입니다.',422);
  if(session.bytes+data.length>session.expected.bytes||session.bytes+data.length>agentVaultUploadLimits.totalBytes)throw new AppError('invalid_input','처음에 알린 전체 크기(또는 200MB)를 넘었습니다.',422);
  if(data.length===0&&file.total!==0)throw new AppError('invalid_input','빈 조각입니다.',422);
  const root=join(session.dir,'files'),target=resolve(root,input.path);
  if(!target.startsWith(root+sep))throw new AppError('invalid_input','폴더 밖을 가리키는 경로입니다.',422);
  try{
   await mkdir(dirname(target),{recursive:true,mode:0o700});
   const handle=await open(target,input.offset===0?'w':'r+',0o600);
   try{if(data.length)await handle.write(data,0,data.length,input.offset);}finally{await handle.close();}
  }catch(error){
   if(input.offset===0){session.files.delete(input.path);session.folded.delete(input.path.normalize('NFC').toLowerCase());}
   throw new AppError('invalid_input',input.path+': 저장하지 못했습니다 ('+((error as NodeJS.ErrnoException).code??'error')+'). 파일과 같은 이름의 폴더가 있나요?',422);
  }
  file.received+=data.length;session.bytes+=data.length;
  if(file.received===file.total&&!file.done){file.done=true;session.completed++;}
 }
 /** A staged file is no longer part of the upload (any part on disk is removed). */
 private async forget(session:Session,path:string){
  const file=session.files.get(path);
  if(!file)return;
  session.files.delete(path);session.folded.delete(path.normalize('NFC').toLowerCase());session.bytes-=file.received;if(file.done)session.completed--;
  await rm(resolve(session.dir,'files',path),{force:true});
 }

 /** Files the browser could not read (changed after the selection …): any staged part is removed and they stop being expected. */
 async skipped(id:string,raw:unknown):Promise<AgentVaultUploadSession>{
  const session=this.session(id),input=AgentVaultUploadSkipped.parse(raw);
  this.fileUpload(session);
  if(session.state!=='uploading')throw new AppError('conflict','이 가져오기는 더 이상 파일을 받지 않습니다.',409);
  for(const {path} of input.files){
   if(session.skipped.has(path))continue;
   session.skipped.add(path);
   await this.forget(session,path);
   session.expected.files=Math.max(0,session.expected.files-1);
  }
  return this.view(session);
 }


 async archiveStart(raw:unknown):Promise<AgentVaultUploadSession>{return archiveStart_.call(this as never,raw);}
 private archiveOf(session:Session):ArchiveState{return archiveOf_.call(this as never,session);}
 async archivePiece(id:string,raw:unknown):Promise<AgentVaultUploadSession>{return archivePiece_.call(this as never,id,raw);}
 private async receiveWhole(session:Session,path:string,data:Buffer,lastModified:number|null){return receiveWhole_.call(this as never,session,path,data,lastModified);}
 async archiveExtract(id:string,raw:unknown):Promise<AgentVaultFolderScan>{return archiveExtract_.call(this as never,id,raw);}

 /**
  * Import of a folder on the AgentOS computer itself (owner only): the server reads the folder, applies the same filters and limits as
  * an upload (hidden files, binaries, node_modules, big files; symbolic links are never followed) and stages what is left in a new
  * session, from where preview and apply work as for an upload. The vault database is copied with SQLite (`VACUUM INTO` of a
  * read-only connection), so a database the skill is writing right now is copied consistently, and its -wal/-shm files are not.
  */
 async fromPath(raw:unknown):Promise<AgentVaultFolderScan>{
  const {path:input}=AgentVaultUploadFromPath.parse(raw);await this.sweep();
  this.roomForSession();
  const root=resolve(input);
  if(input.split('/').some(part=>part==='..'||part==='.'||part===''&&input.indexOf('//')>=0))throw new AppError('invalid_input','경로에 .. 또는 중복된 /가 없는 절대 경로를 입력하세요.',422);
  const info=await lstat(root).catch(()=>null);
  if(!info)throw new AppError('not_found','이 경로가 AgentOS가 있는 컴퓨터에 없습니다: '+root+'. 경로를 확인하세요(브라우저가 있는 컴퓨터가 아니라 AgentOS가 실행 중인 컴퓨터의 경로입니다).',404);
  if(info.isSymbolicLink())throw new AppError('invalid_input','심볼릭 링크는 따라가지 않습니다. 링크가 가리키는 실제 폴더 경로를 입력하세요.',422);
  if(!info.isDirectory())throw new AppError('invalid_input','폴더가 아닙니다: '+root,422);
  const real=await realpath(root);
  const guarded=[this.options.stagingDir,this.options.backupDir,this.vault.vaultPath,...this.options.forbidden??[]].filter((item):item is string=>!!item);
  for(const item of guarded){
   const forbidden=await realpath(item).catch(()=>resolve(item));
   if(real===forbidden||real.startsWith(forbidden+sep)||forbidden.startsWith(real+sep))throw new AppError('forbidden','AgentOS의 내부 폴더이거나 내부 폴더를 포함하는 경로라 읽지 않습니다. 가져올 vault 폴더만 입력하세요.',403);
  }
  const session=this.newSession(root.split('/').pop()||null,null,{files:0,bytes:0}),id=session.id,dir=session.dir,files=join(dir,'files');
  await mkdir(files,{recursive:true,mode:0o700});
  const skipped=new Map<string,{count:number;examples:string[]}>();
  const skip=(reason:string,path:string)=>{const entry=skipped.get(reason);if(entry){entry.count++;if(entry.examples.length<3)entry.examples.push(path);}else skipped.set(reason,{count:1,examples:[path]});};
  const picked:{path:string;size:number}[]=[];
  let scanned=0,dbNote:string|null=null,database:AgentVaultFolderScan['database']='missing';
  const walk=async(relative:string,depth:number):Promise<void>=>{
   const names=await readdir(join(root,relative)).catch(()=>{skip('읽을 수 없는 폴더',relative||'.');return [] as string[];});
   names.sort();
   for(const name of names){
    const path=relative?relative+'/'+name:name;
    if(scanned>agentVaultUploadLimits.files*2)return;
    const entry=await lstat(join(root,path)).catch(()=>null);
    if(!entry){skip(agentVaultUnreadableReason,path);scanned++;continue;}
    if(entry.isSymbolicLink()){skip('심볼릭 링크(따라가지 않음)',path);scanned++;continue;}
    if(entry.isDirectory()){
     if(depth>=30){skip('너무 깊은 폴더',path);continue;}
     if(name==='node_modules'||name.startsWith('.')&&!(depth===0&&name==='.agent-vault')){skip(name==='node_modules'?'node_modules':'숨김 파일·폴더',path+'/');continue;}
     await walk(path,depth+1);continue;
    }
    scanned++;
    if(!entry.isFile()){skip('일반 파일이 아님',path);continue;}
    const reason=agentVaultUploadSkip(path,entry.size);
    if(reason){skip(reason,path);continue;}
    picked.push({path,size:entry.size});
   }
  };
  try{
   await walk('',0);
   const total=picked.reduce((sum,file)=>sum+file.size,0);
   if(picked.length>agentVaultUploadLimits.files)throw new AppError('invalid_input','올릴 파일이 '+picked.length.toLocaleString()+'개라 한 번에 가져올 수 있는 '+agentVaultUploadLimits.files.toLocaleString()+'개를 넘습니다. 하위 폴더를 나누어 가져오세요.',422);
   if(total>agentVaultUploadLimits.totalBytes)throw new AppError('invalid_input','올릴 파일이 합계 '+(total/1024/1024).toFixed(1)+'MB라 한도 200MB를 넘습니다. 하위 폴더를 나누어 가져오세요.',422);
   session.busy=true;
   this.sessions.set(id,session);
   try{
    const made=new Set<string>();
    const copyOne=async(file:{path:string;size:number}):Promise<void>=>{
     const folded=file.path.normalize('NFC').toLowerCase();
     if(session.folded.has(folded)){skip('대소문자만 다른 경로',file.path);return;}
     const target=join(files,file.path),parent=dirname(target);
     let handle;
     try{
      handle=await open(join(root,file.path),constants.O_RDONLY|constants.O_NOFOLLOW);
      const seen=await handle.stat(),isDatabase=file.path===agentVaultDatabaseFiles[0];
      if(!seen.isFile()||seen.size>(isDatabase?agentVaultUploadLimits.databaseBytes:agentVaultUploadLimits.fileBytes)){skip(agentVaultUnreadableReason,file.path);return;}
      const data=isDatabase?Buffer.alloc(0):await handle.readFile();
      if(!made.has(parent)){await mkdir(parent,{recursive:true,mode:0o700});made.add(parent);}
      if(isDatabase){
       await handle.close();handle=undefined;
       await this.copyDatabase(join(root,file.path),target).then(()=>{database='copied';},error=>{database='failed';dbNote='기억 데이터베이스(memory.db)를 복사하지 못했습니다: '+(error instanceof Error?error.message:String(error)).slice(0,200)+'. 기억(memories)은 가져오지 않습니다. Agent Vault를 쓰는 에이전트를 잠시 멈추거나 잠시 뒤 다시 시도하세요.';skip('기억 데이터베이스를 복사하지 못함',file.path);});
       if(database!=='copied')return;
       const size=(await stat(target)).size;
       session.files.set(file.path,{total:size,received:size,lastModified:null,done:true});session.folded.add(folded);session.completed++;session.bytes+=size;return;
      }
      await writeFile(target,data,{mode:0o600});
      session.files.set(file.path,{total:data.length,received:data.length,lastModified:Math.round(seen.mtimeMs),done:true});session.folded.add(folded);session.completed++;session.bytes+=data.length;
     }catch{skip(agentVaultUnreadableReason,file.path);}
     finally{await handle?.close().catch(()=>undefined);}
    };
    for(let index=0;index<picked.length;index+=16)await Promise.all(picked.slice(index,index+16).map(copyOne));
    if(database==='missing'&&picked.some(file=>file.path===agentVaultDatabaseFiles[0])){database='failed';dbNote??='기억 데이터베이스(memory.db)를 읽지 못했습니다. 기억(memories)은 가져오지 않습니다. 잠시 뒤 다시 시도하세요.';}
    session.expected={files:session.files.size,bytes:session.bytes};
   }catch(error){this.sessions.delete(id);throw error;}
   finally{session.busy=false;}
   if(database==='missing'&&!picked.some(file=>file.path===agentVaultDatabaseFiles[0])&&skipped.has('64MB를 넘는 데이터베이스')){database='skipped';dbNote='memory.db가 64MB를 넘어 가져오지 않습니다. 기억(memories)은 가져오지 않습니다.';}
   if(!session.files.size)throw new AppError('invalid_input','가져올 수 있는 Markdown·JSON 파일이 없습니다: '+root,422);
   return {session:this.view(session),root,scanned,uploaded:session.files.size,bytes:session.bytes,
    skipped:[...skipped].map(([reason,{count,examples}])=>({reason,count,examples})).sort((a,b)=>b.count-a.count),database,databaseNote:dbNote};
  }catch(error){
   this.sessions.delete(id);await rm(dir,{recursive:true,force:true});
   throw error;
  }
 }

 /** A consistent copy of a (possibly live, WAL-mode) SQLite database: VACUUM INTO from a read-only connection; if that cannot open it, from a scratch copy of the files. */
 private async copyDatabase(source:string,target:string):Promise<void>{
  const {DatabaseSync}=await import('node:sqlite');
  const into=(file:string,readOnly:boolean)=>{
   const db=new DatabaseSync(file,{readOnly});
   try{db.exec('PRAGMA busy_timeout=5000');db.exec("VACUUM INTO '"+target.replace(/'/g,"''")+"'");}finally{db.close();}
  };
  await rm(target,{force:true});
  try{into(source,true);return;}
  catch(first){
   await rm(target,{force:true});
   const scratch=await mkdtemp(join(this.options.stagingDir,'.db-'));
   try{
    const copy=join(scratch,'memory.db');
    await copyFile(source,copy);
    // The side files are copied after the database; a -wal written meanwhile is still a valid log for SQLite to replay.
    await copyFile(source+'-wal',copy+'-wal').catch(()=>undefined);
    try{into(copy,false);}catch{throw first;}
   }finally{await rm(scratch,{recursive:true,force:true});}
  }
 }

 async cancel(id:string):Promise<{id:string;removed:true}>{
  const session=this.session(id);
  if(session.busy)throw new AppError('conflict','가져오기를 적용하는 중이라 취소할 수 없습니다.',409);
  await this.drop(session);return {id,removed:true};
 }

 /** The dry run: what applying would do with these options, and every conflict the owner can decide. Nothing is written. */
 async plan(id:string,raw:unknown):Promise<AgentVaultUploadPlan>{
  const session=this.session(id),options=AgentVaultUploadOptions.parse(raw??{});
  this.complete(session);
  if(session.busy)throw new AppError('conflict','가져오기를 적용하는 중입니다.',409);
  session.busy=true;
  try{
   const classified=await this.classify(session,options);
   session.classified=classified;
   const {plan}=this.resolve(session,classified,options);
   if(session.state==='uploading')session.state='ready';
   return plan;
  }finally{session.busy=false;}
 }


 private jobView(job:AgentVaultUploadJob):AgentVaultUploadJob{return {...job,bytes:{...job.bytes},counts:{...job.counts}};}
 job(id:string):AgentVaultUploadJob{return job_.call(this as never,id);}
 async jobList():Promise<{jobs:AgentVaultUploadJob[]}>{return jobList_.call(this as never);}
 async applyStart(id:string,raw:unknown,afterWrite?:()=>void):Promise<AgentVaultUploadJob>{return applyStart_.call(this as never,id,raw,afterWrite);}
 async apply(id:string,raw:unknown,afterWrite?:()=>void):Promise<AgentVaultUploadResult>{return apply_.call(this as never,id,raw,afterWrite);}

 private startJob(id:string,raw:unknown,afterWrite?:()=>void):JobEntry{return startJob_.call(this as never,id,raw,afterWrite);}

 private cachedPlan(session:Session,options:Options):Classified|null{return cachedPlan_.call(this as never,session,options);}

 private async run(session:Session,input:ApplyInput,job:AgentVaultUploadJob,afterWrite?:()=>void):Promise<AgentVaultUploadResult>{return run_.call(this as never,session,input,job,afterWrite);}

 private complete(session:Session){
  if(session.archive&&!session.archive.extracted)throw new AppError('conflict','압축 파일을 아직 다 받지 않았거나 풀지 않았습니다. 올리기가 끝난 뒤 미리보기를 만드세요.',409);
  const view=this.view(session);
  if(view.received.complete<session.expected.files||view.received.files<session.expected.files)
   throw new AppError('conflict','아직 올라오지 않은 파일이 있습니다 ('+view.received.complete+'/'+session.expected.files+'). 업로드가 끝난 뒤 미리보기를 만드세요.',409);
 }

 private async write(op:Operation,action:AgentVaultUploadAction):Promise<{outcome:AgentVaultUploadOutcome;ref:string|null;error:null}>{
  if(op.type==='doc'){
   const body=await this.vault.tool('doc_write',{path:op.path,mode:op.mode,content:op.content,title:op.title,type:'concept',tags:['imported'],...op.expectedHash?{expectedHash:op.expectedHash}:{}});
   return {outcome:action==='replace'?'replaced':action==='append'?'appended':action==='keep-both'?'kept-both':'created',ref:String(body.path??op.path),error:null};
  }
  if(op.type==='remember'){
   const body=await this.vault.tool('remember',{...op.scope==='global'?{scope:'global'}:{scope:'project',project:op.project},title:op.title,content:op.content,tags:op.tags});
   return {outcome:body.created===false?'duplicate':'created',ref:String(body.ref??''),error:null};
  }
  const body=await this.vault.tool('log_write',{project:op.project,kind:op.kind,slug:op.slug,title:op.title,content:op.content});
  return {outcome:body.created===false?'duplicate':'created',ref:String(body.ref??''),error:null};
 }

 /**
  * Before anything is written: the notes that will be replaced or appended to (copied with their vault paths) and, when durable
  * memories are added, a consistent snapshot of the vault database (SQLite `VACUUM INTO`, a file copy if that is not possible),
  * with a manifest of the plan. New notes need no backup: removing them undoes them. Progress: files and bytes.
  */
 private async backup(plan:AgentVaultUploadPlan,items:Planned[],progress?:(done:number,total:number,bytesDone:number,bytesTotal:number)=>void):Promise<string|null>{
  const root=this.vault.vaultPath;
  if(!root)return null;
  const stamp=this.now().toISOString().replace(/[:.]/g,'-');
  const dir=join(this.options.backupDir,stamp+'-'+plan.planId);
  await mkdir(join(dir,'files'),{recursive:true,mode:0o700});
  const sources:{path:string;source:string;target:string;size:number}[]=[];
  for(const item of items){
   if(!item.backup)continue;
   const source=resolve(root,item.backup),target=resolve(dir,'files',item.backup);
   if(!source.startsWith(resolve(root)+sep)||!target.startsWith(resolve(dir,'files')+sep))continue;
   sources.push({path:item.backup,source,target,size:(await stat(source).catch(()=>null))?.size??0});
  }
  const databaseSource=join(root,'.agent-vault','memory.db');
  const databaseSize=items.some(item=>item.op&&item.op.type!=='doc')?(await stat(databaseSource).catch(()=>null))?.size??null:null;
  const total=sources.length+(databaseSize!==null?1:0),bytesTotal=sources.reduce((sum,item)=>sum+item.size,0)+(databaseSize??0);
  let done=0,bytesDone=0;
  progress?.(done,total,bytesDone,bytesTotal);
  const copied:string[]=[];
  for(const item of sources){
   await mkdir(dirname(item.target),{recursive:true,mode:0o700});await copyFile(item.source,item.target);copied.push(item.path);
   done++;bytesDone+=item.size;progress?.(done,total,bytesDone,bytesTotal);
  }
  let database:string|null=null;
  if(databaseSize!==null){
   database=join(dir,'memory.db');
   try{await vacuumInto(databaseSource,database,true);}
   catch{
    await copyFile(databaseSource,database);
    await copyFile(databaseSource+'-wal',database+'-wal').catch(()=>undefined);
   }
   done++;bytesDone+=databaseSize;progress?.(done,total,bytesDone,bytesTotal);
  }
  await writeFile(join(dir,'manifest.json'),JSON.stringify({planId:plan.planId,createdAt:this.now().toISOString(),vault:root,options:plan.options,files:copied,database:database?'memory.db':null,
   writes:items.filter(item=>item.op).map(item=>({path:item.path,action:item.action,target:item.target})),
   restore:'files/ 아래 문서는 vault의 같은 경로로 되돌려 복사하면 됩니다. memory.db는 가져오기 직전의 기억 데이터베이스입니다(Agent Vault를 멈춘 뒤 .agent-vault/memory.db로 되돌립니다).'},null,1),{mode:0o600});
  return dir;
 }


 /** A note at a vault path as the skill reads it: missing, or present with its body hash (null when truncated) and what a replace needs. */
 private async readExisting(path:string):Promise<Existing>{
  let body:Row;
  try{body=await this.vault.tool('doc_read',{path,maxChars:100_000});}
  catch(error){
   if(error instanceof AppError&&error.code==='not_found')return {state:'missing'};
   // Not readable through the skill (a hidden or generated area): treat as a conflict, never overwrite.
   if(error instanceof AppError&&error.code==='invalid_input')return {state:'present',bodyHash:null,sha256:'',updated:null,replaceable:false};
   throw error;
  }
  const content=String(body.content??''),frontmatter=typeof body.frontmatter==='object'&&body.frontmatter?body.frontmatter as Row:{};
  return {state:'present',bodyHash:body.truncated!==true?sha(normalized(stripFrontmatter(content))):null,sha256:typeof body.sha256==='string'?body.sha256:'',
   updated:day(typeof frontmatter.updated==='string'?frontmatter.updated:undefined),replaceable:typeof body.sha256==='string'&&body.truncated!==true};
 }

 private async classify(session:Session,options:Options,progress?:Progress):Promise<Classified>{return classify_.call(this as never,session,options,progress);}

 private resolve(session:Session,classified:Classified,options:Options):{plan:AgentVaultUploadPlan;items:Planned[]}{return resolve_.call(this as never,session,classified,options);}

 /** Durable records already in one namespace: import tags and content hashes (exact, or title and beginning for long records). */
 private async knownMemories(scope:'project'|'global',project:string|null,existingProjects:Set<string>):Promise<KnownMemories>{
  const known:KnownMemories={tags:new Set(),exact:new Set(),prefixes:new Set()};
  if(scope==='project'&&project&&!existingProjects.has(project))return known;
  for(const kind of ['knowledge','log']){
   for(let offset=0;offset<20_000;offset+=50){
    const body=await this.vault.tool('history',{...scope==='global'?{scope:'global'}:{scope:'project',project},kind,limit:50,offset});
    const rows=Array.isArray(body.records)?body.records as Row[]:[];
    for(const row of rows){
     for(const tag of Array.isArray(row.tags)?row.tags:[])if(typeof tag==='string'&&tag.startsWith('import-'))known.tags.add(tag);
     if(typeof row.title!=='string'||typeof row.content!=='string')continue;
     const content=normalized(stripKindLine(row.content));
     if(row.truncated!==true)known.exact.add(sha(row.title.trim()+'\n'+content).slice(0,12));
     else if(content.length>=300)known.prefixes.add(prefixKey(row.title,content));
    }
    if(body.hasMore!==true||!rows.length)break;
   }
  }
  return known;
 }
}
interface KnownMemories {tags:Set<string>;exact:Set<string>;prefixes:Set<string>}
const prefixKey=(title:string,content:string)=>content.length<300?'':sha(title.trim()+'\n'+content.slice(0,300)).slice(0,16);
/** What decides where things go (the plan id depends on it); the conflict choices do not. */
const mappingKey=(options:Options)=>JSON.stringify([options.projectMode,options.project??null]);

/** A consistent single-file copy of a SQLite database (a -wal next to `source` is replayed unless read-only). */
async function vacuumInto(source:string,target:string,readOnly=false):Promise<void>{
 const {DatabaseSync}=await import('node:sqlite');
 await rm(target,{force:true});
 await mkdir(dirname(target),{recursive:true,mode:0o700});
 const db=new DatabaseSync(source,{readOnly});
 try{db.exec('PRAGMA busy_timeout=5000');db.exec("VACUUM INTO '"+target.replace(/'/g,"''")+"'");}finally{db.close();}
}

interface DatabaseRow {id:number;scope:string;project:string|null;title:string;content:string;tags:string[];status:string;kind:string;sourcePath:string|null}
/** The durable records of an uploaded vault database (its staged copy; the owner's own database is never opened here). */
async function readDatabase(file:string):Promise<{rows:DatabaseRow[];truncated:boolean}>{
 const {DatabaseSync}=await import('node:sqlite');
 const db=new DatabaseSync(file);
 try{
  const columns=new Set((db.prepare('PRAGMA table_info(memories)').all() as Row[]).map(row=>String(row.name)));
  if(!columns.has('title')||!columns.has('content'))throw new Error('memories 표가 없습니다');
  const kind=columns.has('kind')?'kind':"'knowledge' AS kind";
  const source=columns.has('source_path')?'source_path':'NULL AS source_path';
  const rows=db.prepare('SELECT id, scope, project, title, content, tags, status, '+kind+', '+source+' FROM memories ORDER BY id DESC LIMIT '+(maxDatabaseRows+1)).all() as Row[];
  return {truncated:rows.length>maxDatabaseRows,rows:rows.slice(0,maxDatabaseRows).reverse().map(row=>{
   let tags:string[]=[];try{const parsed=JSON.parse(String(row.tags??'[]')) as unknown;if(Array.isArray(parsed))tags=parsed.filter((tag):tag is string=>typeof tag==='string');}catch{/* no tags */}
   return {id:Number(row.id),scope:String(row.scope??'project'),project:typeof row.project==='string'?row.project:null,title:String(row.title??''),content:String(row.content??''),tags,status:String(row.status??'active'),kind:String(row.kind??'knowledge'),
    sourcePath:typeof row.source_path==='string'&&row.source_path?row.source_path:null};
  })};
 }finally{db.close();}
}

/** Internals shared with agent-vault-upload-{archive,jobs,plan}.ts (the larger methods live there). */
export {sha,normalized,projectId,logKinds,maxItemsShown,maxContentChars,maxDatabaseRows,folderSlug,titleOf,day,prefixKey,mappingKey,vacuumInto,readDatabase};
export type {Row,Options,StagedFile,Session,Operation,Planned,KnownMemories,DatabaseRow};
