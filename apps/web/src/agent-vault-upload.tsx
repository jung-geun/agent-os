import {useEffect,useMemo,useRef,useState,type DragEvent} from 'react';
import {useQueryClient} from '@tanstack/react-query';
import {
 agentVaultDatabaseFiles,agentVaultUnreadableReason,agentVaultUploadLayout,agentVaultUploadLimits,agentVaultUploadSkip,
 type AgentVaultFolderScan,type AgentVaultUploadAction,type AgentVaultUploadOutcome,type AgentVaultUploadPlan,type AgentVaultUploadResult,type AgentVaultUploadSession,
} from '@agent-os/contracts/agent-vault';
import {agentVaultArchiveFormat,agentVaultArchiveLimits,type AgentVaultArchiveFormat,type AgentVaultConflictChoice,type AgentVaultUploadJob} from '@agent-os/contracts/agent-vault';
import {api,ApiError} from './api.ts';
import {describeVaultError} from './agent-vault-browser.tsx';
import {type PackFile} from './agent-vault-upload-archive.ts';
import {uploadArchiveFile as uploadArchiveFile_,uploadPacked,type UploadFlow} from './agent-vault-upload-flow.ts';
import {ConflictStep,effectiveChoice} from './agent-vault-upload-conflicts.tsx';
import {remember,useJobWatch} from './agent-vault-upload-job.ts';
import {JobProgress,elapsed} from './agent-vault-upload-progress.tsx';
import {ArchivePreview,ImportResult,PlanPreview,ScanPreview,SkippedReport,UploadProgress} from './agent-vault-upload-sections.tsx';
export {archivePieces,gzipTar,sendArchive,tarEntryHeader,tarStream,type PackFile} from './agent-vault-upload-archive.ts';
export {effectiveChoice} from './agent-vault-upload-conflicts.tsx';

/** One file of the chosen folder, with its path inside the folder. */
export interface Picked {path:string;file:File;skip:string|null}
export interface Skipped {path:string;reason:string}
interface Selection {name:string|null;files:Picked[];symlinks:number}
interface ArchivePick {file:File;format:AgentVaultArchiveFormat}

export const base='/api/agent-vault/uploads';
/** At this many files a folder goes as one compressed archive by default (one request per 640 KB instead of per batch of files). */
export const archiveThreshold=200;
export const bytes=(value:number)=>value<1024?value+' B':value<1024*1024?(value/1024).toFixed(1)+' KB':(value/1024/1024).toFixed(1)+' MB';
export const actionLabels:Record<AgentVaultUploadAction|AgentVaultUploadOutcome,string>={create:'새로 추가',created:'추가됨',duplicate:'이미 있음',conflict:'충돌 · 건너뜀',replace:'덮어씀',replaced:'덮어씀','keep-both':'둘 다 보관','kept-both':'둘 다 보관함',append:'끝에 덧붙임',appended:'덧붙임',credential:'자격 증명 · 건너뜀',invalid:'올바르지 않음',skipped:'건너뜀',failed:'실패'};
const kindLabels={note:'문서',knowledge:'기억',log:'작업 기록',meta:'메타'} as const;

/** Paths inside the chosen folder: the folder's own name is dropped (it becomes the import's name). */
export function folderSelection(entries:{path:string;file:File;unreadable?:boolean}[],symlinks=0):Selection{
 const clean=entries.map(entry=>({...entry,path:entry.path.replace(/^\/+/,'')}));
 const first=clean[0]?.path.split('/')[0];
 const shared=first&&clean.every(entry=>entry.path.startsWith(first+'/'));
 const files=clean.map(entry=>{const path=shared?entry.path.slice(first.length+1):entry.path;return {path,file:entry.file,skip:entry.unreadable?agentVaultUnreadableReason:agentVaultUploadSkip(path,entry.file.size)};}).sort((a,b)=>a.path.localeCompare(b.path));
 return {name:shared?first:null,files,symlinks};
}

/** Every file below the dropped folders (webkitGetAsEntry), read directory by directory. */
async function droppedFiles(items:DataTransferItemList):Promise<{path:string;file:File;unreadable?:boolean}[]>{
 const roots=[...items].map(item=>item.webkitGetAsEntry?.()).filter((entry):entry is FileSystemEntry=>!!entry);
 const out:{path:string;file:File;unreadable?:boolean}[]=[];
 const walk=async(entry:FileSystemEntry,depth:number):Promise<void>=>{
  if(out.length>agentVaultUploadLimits.files+1000||depth>40)return;
  if(entry.isFile){
   // One file that cannot be opened is listed as left out; it never stops the folder from being read.
   try{const file=await new Promise<File>((resolve,reject)=>(entry as FileSystemFileEntry).file(resolve,reject));out.push({path:entry.fullPath,file});}
   catch{out.push({path:entry.fullPath,file:new File([],entry.name),unreadable:true});}
   return;
  }
  if(!entry.isDirectory)return;
  // Hidden folders and node_modules are never uploaded: not even read.
  if(depth>0&&(entry.name.startsWith('.')&&entry.name!=='.agent-vault'||entry.name==='node_modules')){out.push({path:entry.fullPath+'/…',file:new File([],entry.name)});return;}
  const reader=(entry as FileSystemDirectoryEntry).createReader();
  for(;;){
   const batch=await new Promise<FileSystemEntry[]>((resolve,reject)=>reader.readEntries(resolve,reject));
   if(!batch.length)break;
   for(const child of batch)await walk(child,depth+1);
  }
 };
 for(const root of roots)await walk(root,0);
 return out;
}

export function base64(view:Uint8Array):string{
 let binary='';
 for(let start=0;start<view.length;start+=0x8000)binary+=String.fromCharCode(...view.subarray(start,start+0x8000));
 return btoa(binary);
}

const sleep=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
/**
 * Reads a picked file completely. The browser refuses (NotReadableError, NotFoundError …) a file that changed or vanished after it was
 * picked: that is tried once more after a short delay and then reported as left out, so one such file never stops the upload.
 * A file whose size no longer matches the selection counts as changed too.
 */
export async function readPickedFile(file:File,options:{delayMs?:number;wait?:(ms:number)=>Promise<void>}={}):Promise<{ok:true;data:ArrayBuffer}|{ok:false;reason:string;error:string}>{
 let error='';
 for(let attempt=0;attempt<2;attempt++){
  if(attempt)await (options.wait??sleep)(options.delayMs??400);
  try{
   const data=await file.arrayBuffer();
   if(data.byteLength===file.size)return {ok:true,data};
   error='크기가 선택했을 때와 다릅니다';
  }catch(caught){error=caught instanceof Error?caught.name:String(caught);}
 }
 return {ok:false,reason:agentVaultUnreadableReason,error};
}
/** Korean text for a browser file error that is not caught per file (e.g. NotReadableError), else the API error text. */
export function describeUploadError(error:unknown):string{
 const name=error instanceof Error?error.name:'';
 if(name==='NotReadableError'||name==='NotFoundError'||name==='SecurityError')return '파일을 읽지 못했습니다(선택한 뒤 파일이 바뀌었거나 읽기 권한이 없습니다). 폴더를 다시 골라 올리거나, “이 Mac의 폴더 경로로 가져오기”를 쓰세요.';
 if(error instanceof ApiError&&(error.status===429||error.code==='rate_limited'))return '요청 한도에 걸렸습니다. 잠시 후 다시 시도하세요.';
 if(error instanceof ApiError&&error.status===413)return '한 번에 보낸 데이터가 서버 한도보다 큽니다. 잠시 후 다시 시도하거나 “이 Mac의 폴더 경로로 가져오기”를 쓰세요.';
 return describeVaultError(error);
}

/** One piece of a picked file in a batch: a whole small file (offset 0, length = size) or one chunkBytes piece of a big file. */
export interface UploadPiece {file:number;offset:number;length:number}
/** Work for one upload worker: the files it reads (each once), then the batches it sends in order, one request each. */
export interface UploadJob {files:number[];batches:UploadPiece[][]}
type PackLimits=Pick<typeof agentVaultUploadLimits,'chunkBytes'|'batchItems'|'batchBytes'|'batchBodyBytes'>;
const encoder=new TextEncoder();
/** An upper estimate of one batch item in the JSON body: base64 data, the quoted path in UTF-8, offsets, sizes and field names. */
const itemBodyBytes=(path:string,length:number)=>Math.ceil(length/3)*4+encoder.encode(JSON.stringify(path)).length+128;
/**
 * Packs the files to upload into requests. Small files go whole, many per request (at most batchItems items, batchBytes file bytes
 * and an estimated body well under batchBodyBytes); a file bigger than chunkBytes is its own job, read once and sent in chunkBytes
 * pieces, several pieces per request. 12,000 notes of 3 KB become about 25 requests instead of 12,000.
 */
export function packUploadJobs(files:readonly {path:string;size:number}[],limits:PackLimits=agentVaultUploadLimits):UploadJob[]{
 const jobs:UploadJob[]=[],bodyBudget=limits.batchBodyBytes-64*1024;
 let current:UploadJob|null=null,raw=0,body=16;
 for(const [index,file] of files.entries()){
  if(file.size>limits.chunkBytes){
   const batches:UploadPiece[][]=[];
   let batch:UploadPiece[]=[],batchRaw=0,batchBody=16;
   for(let offset=0;offset<file.size;offset+=limits.chunkBytes){
    const length=Math.min(limits.chunkBytes,file.size-offset),cost=itemBodyBytes(file.path,length);
    if(batch.length&&(batchRaw+length>limits.batchBytes||batchBody+cost>bodyBudget||batch.length>=limits.batchItems)){batches.push(batch);batch=[];batchRaw=0;batchBody=16;}
    batch.push({file:index,offset,length});batchRaw+=length;batchBody+=cost;
   }
   batches.push(batch);jobs.push({files:[index],batches});
   continue;
  }
  const cost=itemBodyBytes(file.path,file.size);
  if(current&&(raw+file.size>limits.batchBytes||body+cost>bodyBudget||current.files.length>=limits.batchItems)){jobs.push(current);current=null;raw=0;body=16;}
  if(!current)current={files:[],batches:[[]]};
  current.files.push(index);current.batches[0]!.push({file:index,offset:0,length:file.size});raw+=file.size;body+=cost;
 }
 if(current)jobs.push(current);
 return jobs;
}
/** How many batch requests the jobs send. */
export const uploadRequestCount=(jobs:readonly UploadJob[])=>jobs.reduce((sum,job)=>sum+job.batches.length,0);

/** Waits ms, in short steps, and stops early when `stopped` turns true (the owner cancelled). */
async function pause(ms:number,stopped?:()=>boolean){for(const end=Date.now()+ms;Date.now()<end&&!stopped?.();)await sleep(Math.min(250,end-Date.now()));}
/**
 * Sends a request again when the server answers 429 (request limit): after Retry-After when the server sent it (at most 60 s), else
 * after 2 s, 4 s, 8 s … (at most 30 s), up to `retries` times. Any other error, or a 429 after the last retry, is thrown.
 */
export async function retryRateLimited<T>(send:()=>Promise<T>,options:{retries?:number;wait?:(ms:number)=>Promise<void>;stopped?:()=>boolean;onWait?:(ms:number,attempt:number)=>void}={}):Promise<T>{
 const retries=options.retries??5;
 for(let attempt=0;;attempt++){
  try{return await send();}
  catch(error){
   if(!(error instanceof ApiError&&error.status===429)||attempt>=retries||options.stopped?.())throw error;
   const ms=error.retryAfterMs!==undefined?Math.min(60_000,Math.max(1000,error.retryAfterMs)):Math.min(30_000,2000*2**attempt);
   options.onWait?.(ms,attempt+1);
   await (options.wait??(delay=>pause(delay,options.stopped)))(ms);
   if(options.stopped?.())throw error;
  }
 }
}

/**
 * 외부 Vault 가져오기: the owner picks (or drops) a folder on their own computer — another Agent Vault or a plain folder of Markdown
 * notes — or an archive of one (.zip, .tar.gz, .tar). A folder with many files goes as one tar.gz the browser packs while it uploads
 * (Control unpacks it); a small one goes file by file in batches. Control makes a dry-run plan of everything as it is (original projects
 * and paths); only when notes conflict with the vault does the owner decide (all at once or one by one). Applying runs in the
 * background with progress (backup, writes, link check) and survives a page reload.
 */
export function VaultUploadPanel({available}:{available:boolean}){
 const cache=useQueryClient();
 const [selection,setSelection]=useState<Selection|null>(null);
 const [archive,setArchive]=useState<ArchivePick|null>(null);
 const [packed,setPacked]=useState<boolean|null>(null);
 const [reading,setReading]=useState(false);
 const [dragging,setDragging]=useState(false);
 const [session,setSession]=useState<AgentVaultUploadSession|null>(null);
 const [progress,setProgress]=useState<{files:number;bytes:number;skipped:number;sent:number;total:number;/** Seconds until a request that hit the request limit is sent again. */wait:number|null}|null>(null);
 const [phase,setPhase]=useState<'select'|'uploading'|'extracting'|'uploaded'|'planning'|'applying'|'done'>('select');
 const [plan,setPlan]=useState<AgentVaultUploadPlan|null>(null);
 const [all,setAll]=useState<AgentVaultConflictChoice>('keep-both');
 const [own,setOwn]=useState<ReadonlyMap<string,AgentVaultConflictChoice>>(new Map());
 const [job,setJob]=useState<AgentVaultUploadJob|null>(null);
 const [result,setResult]=useState<AgentVaultUploadResult|null>(null);
 const [confirmed,setConfirmed]=useState(false);
 const [error,setError]=useState<unknown>(null);
 const [mode,setMode]=useState<'browser'|'path'>('browser');
 const [folderPath,setFolderPath]=useState('');
 const [scan,setScan]=useState<AgentVaultFolderScan|null>(null);
 const [left,setLeft]=useState<Skipped[]>([]);
 const cancelled=useRef(false);
 const input=useRef<HTMLInputElement>(null);
 const archiveInput=useRef<HTMLInputElement>(null);
 useEffect(()=>{input.current?.setAttribute('webkitdirectory','');input.current?.setAttribute('directory','');},[]);

 useJobWatch({phase,job,session,cache,setJob,setPhase,setResult,setPlan,setError});
 const uploadable=useMemo(()=>selection?.files.filter(file=>!file.skip)??[],[selection]);
 const summary=useMemo(()=>{
  if(!selection)return null;
  const total=selection.files.reduce((sum,file)=>sum+file.file.size,0),size=uploadable.reduce((sum,file)=>sum+file.file.size,0);
  const reasons=new Map<string,Picked[]>();for(const file of selection.files)if(file.skip){const list=reasons.get(file.skip);if(list)list.push(file);else reasons.set(file.skip,[file]);}
  const layout=agentVaultUploadLayout(uploadable.map(file=>file.path));
  const problem=!uploadable.length?'올릴 수 있는 Markdown·JSON 파일이 없습니다.':uploadable.length>agentVaultUploadLimits.files?'파일이 '+uploadable.length.toLocaleString()+'개라 한 번에 올릴 수 있는 '+agentVaultUploadLimits.files.toLocaleString()+'개를 넘습니다.':size>agentVaultUploadLimits.totalBytes?'올릴 파일이 '+bytes(size)+'라 한도 200MB를 넘습니다.':null;
  return {total,size,reasons:[...reasons],layout,problem};
 },[selection,uploadable]);
 const canPack=typeof CompressionStream!=='undefined';
 const packing=packed??(canPack&&uploadable.length>=archiveThreshold);

 const clear=()=>{setScan(null);setLeft([]);setError(null);setPlan(null);setResult(null);setJob(null);setConfirmed(false);setSession(null);setProgress(null);setOwn(new Map());setAll('keep-both');setPhase('select');};
 const reset=async()=>{
  cancelled.current=true;
  if(session&&phase!=='done'&&phase!=='applying')await api(base+'/'+session.id,undefined,'DELETE').catch(()=>undefined);
  remember(null);clear();setSelection(null);setArchive(null);setPacked(null);
  if(input.current)input.current.value='';
  if(archiveInput.current)archiveInput.current.value='';
 };
 const choose=(next:Selection)=>{clear();setArchive(null);setPacked(null);setSelection(next);};
 const chooseArchive=(file:File)=>{
  const format=agentVaultArchiveFormat(file.name);
  clear();setSelection(null);
  if(!format){setArchive(null);setError(new Error('.zip, .tar.gz(.tgz), .tar 파일만 고를 수 있습니다.'));return;}
  setArchive({file,format});
 };
 const drop=async(event:DragEvent<HTMLDivElement>)=>{
  event.preventDefault();setDragging(false);
  if(phase==='uploading'||phase==='applying'||phase==='extracting')return;
  const single=event.dataTransfer.items.length===1?event.dataTransfer.items[0]?.webkitGetAsEntry?.():null;
  if(single?.isFile&&agentVaultArchiveFormat(single.name)){const file=event.dataTransfer.files[0];if(file){chooseArchive(file);return;}}
  setReading(true);
  try{const entries=await droppedFiles(event.dataTransfer.items);choose(folderSelection(entries));}
  catch(caught){setError(caught);}finally{setReading(false);}
 };
 const switchMode=async(next:'browser'|'path')=>{if(next===mode||busy)return;await reset();setMode(next);};
 const readFolder=async()=>{
  const path=folderPath.trim();if(!path)return;
  cancelled.current=false;setError(null);setPlan(null);setResult(null);setConfirmed(false);setScan(null);setSession(null);setPhase('uploading');
  try{const found=await api<AgentVaultFolderScan>(base+'/from-path',{path});setScan(found);setSession(found.session);setPhase('uploaded');}
  catch(caught){setError(caught);setPhase('select');}
 };

 const flow:UploadFlow={cancelled,setProgress,setPhase,setSession,setError,setScan,setLeft};
 const uploadArchiveFile=()=>archive?uploadArchiveFile_(flow,archive):Promise.resolve();
 const upload=async()=>{
  if(!selection||!summary||summary.problem)return;
  cancelled.current=false;setError(null);setPhase('uploading');
  const files=uploadable,total=summary.size;
  let created:AgentVaultUploadSession|null=null;
  try{
   if(packing){await uploadPacked(flow,selection,files,total,session=>{created=session;});return;}
   created=await api<AgentVaultUploadSession>(base,{...selection.name?{name:selection.name.slice(0,200)}:{},files:files.length,bytes:total});
   setSession(created);
   const id=created.id,done={files:0,bytes:0,skipped:0,sent:0,total};setProgress({...done,wait:null});
   const skipped:Skipped[]=[];
   // Many small files per request (big files in chunks): a 12k-note vault is a few dozen requests, not one per file.
   const jobs=packUploadJobs(files.map(picked=>({path:picked.path,size:picked.file.size})));
   const stopped=()=>cancelled.current;
   const send=(items:unknown[])=>retryRateLimited(()=>api(base+'/'+id+'/batch',{items}),{stopped,onWait:ms=>setProgress({...done,wait:Math.ceil(ms/1000)})});
   let next=0;
   const worker=async()=>{
    while(!cancelled.current&&next<jobs.length){
     const job=jobs[next++]!,data=new Map<number,Uint8Array>();
     for(let index=0;index<job.files.length;index+=16){
      if(cancelled.current)return;
      await Promise.all(job.files.slice(index,index+16).map(async number=>{
       const picked=files[number]!,read=await readPickedFile(picked.file);
       if(read.ok)data.set(number,new Uint8Array(read.data));
       else{skipped.push({path:picked.path,reason:read.reason});done.files++;done.skipped++;}
      }));
     }
     setProgress({...done,wait:null});
     for(const batch of job.batches){
      const pieces=batch.filter(piece=>data.has(piece.file));
      if(!pieces.length)continue;
      if(cancelled.current)return;
      const items=pieces.map(piece=>{const view=data.get(piece.file)!,picked=files[piece.file]!;return {path:picked.path,offset:piece.offset,total:view.length,data:base64(view.subarray(piece.offset,piece.offset+piece.length)),lastModified:Math.max(0,Math.round(picked.file.lastModified||0))};});
      // A failure after the owner cancelled (or after the other worker failed) is not reported again.
      try{await send(items);}catch(caught){if(cancelled.current)return;throw caught;}
      for(const piece of pieces){done.bytes+=piece.length;if(piece.offset+piece.length>=data.get(piece.file)!.length)done.files++;}
      setProgress({...done,wait:null});
     }
    }
   };
   // Two requests at a time, never the whole folder at once; a request that still fails after its retries stops the others.
   await Promise.all([worker(),worker()].map(job=>job.catch(caught=>{cancelled.current=true;throw caught;})));
   if(cancelled.current){await api(base+'/'+id,undefined,'DELETE').catch(()=>undefined);setSession(null);setProgress(null);setPhase('select');return;}
   for(let index=0;index<skipped.length;index+=100)await retryRateLimited(()=>api(base+'/'+id+'/skipped',{files:skipped.slice(index,index+100)}));
   setLeft(skipped);setPhase('uploaded');
  }catch(caught){
   setError(caught);setPhase('select');
   if(created)await api(base+'/'+created.id,undefined,'DELETE').catch(()=>undefined);
   setSession(null);
  }
 };
 const makePlan=async()=>{
  if(!session)return;setError(null);setPhase('planning');setConfirmed(false);setOwn(new Map());
  try{setPlan(await api<AgentVaultUploadPlan>(base+'/'+session.id+'/plan',{}));}
  catch(caught){setError(caught);}finally{setPhase('uploaded');}
 };
 const apply=async()=>{
  if(!session||!plan)return;setError(null);
  const resolutions=plan.conflicts.flatMap(conflict=>{const choice=own.get(conflict.path);return choice&&choice!==all?[{path:conflict.path,choice}]:[];});
  try{
   const started=await api<AgentVaultUploadJob>(base+'/'+session.id+'/job',{planId:plan.planId,conflict:all,...resolutions.length?{resolutions}:{}});
   remember(started.id);setJob(started);
   if(started.state==='done'&&started.result){setResult(started.result);setPlan(null);setPhase('done');await cache.invalidateQueries({queryKey:['agent-vault']});}
   else if(started.state==='failed'){setError(new ApiError(started.error?.code??'failed',started.error?.message??'가져오기를 끝내지 못했습니다.',409));setPlan(null);remember(null);}
   else setPhase('applying');
  }catch(caught){setError(caught);if(caught instanceof ApiError&&caught.code==='revision_conflict')setPlan(null);setPhase('uploaded');}
 };
 const databaseMissing=mode==='browser'&&!scan&&left.some(item=>(agentVaultDatabaseFiles as readonly string[]).includes(item.path));
 const resolved=useMemo(()=>{
  const counts={replace:0,'keep-both':0,skip:0} as Record<AgentVaultConflictChoice,number>;
  for(const conflict of plan?.conflicts??[])counts[effectiveChoice(conflict,all,own)]++;
  // Conflicts past the listed ones follow the choice for all (or are skipped where that is not possible).
  if(plan&&plan.conflictsTotal>plan.conflicts.length)counts[all]+=plan.conflictsTotal-plan.conflicts.length;
  return counts;
 },[plan,all,own]);
 const writes=plan?plan.counts.create+plan.counts.replace+plan.counts['keep-both']+plan.counts.append+resolved.replace+resolved['keep-both']:0;
 const notWritten=plan?plan.groups.reduce((sum,group)=>sum+(group.action==='conflict'?0:group.count),0):0;
 const busy=phase==='uploading'||phase==='extracting'||phase==='planning'||phase==='applying'||reading;
 const showScan=scan&&session&&phase!=='uploading'&&phase!=='extracting'&&phase!=='done'&&phase!=='applying';

 return <section aria-labelledby="vault-upload-heading" className="vault-upload">
  <h2 id="vault-upload-heading">외부 Vault 가져오기</h2>
  <p className="muted vault-upload-intro">다른 Agent Vault나 Markdown 노트 폴더를 원래 구조 그대로 이 vault로 가져옵니다(없는 프로젝트는 새로 만듦). 미리보기로 확인한 뒤에만 쓰고, 쓰기 전에 바뀔 파일과 기억 데이터베이스를 백업합니다. 이미 있는 문서와 내용이 다를 때만 어떻게 할지 묻습니다.</p>
  {!available&&<p className="muted">Agent Vault가 연결되어 있을 때 쓸 수 있습니다.</p>}
  <div className="vault-upload-modes" role="group" aria-label="가져오는 방법 선택">
   <button type="button" className={mode==='browser'?'':'secondary'} aria-pressed={mode==='browser'} disabled={busy} onClick={()=>void switchMode('browser')}>이 브라우저의 폴더 올리기</button>
   <button type="button" className={mode==='path'?'':'secondary'} aria-pressed={mode==='path'} disabled={busy} onClick={()=>void switchMode('path')}>이 Mac의 폴더 경로로 가져오기</button>
  </div>
  {mode==='path'&&<form className="vault-dropzone vault-path-form" onSubmit={event=>{event.preventDefault();void readFolder();}}>
   <label className="vault-upload-pick"><span>AgentOS가 있는 컴퓨터의 폴더 경로</span>
    <input value={folderPath} disabled={!available||busy||phase!=='select'} onChange={event=>setFolderPath(event.target.value)} placeholder="/Users/owner/.vault" spellCheck={false} autoComplete="off" aria-describedby="vault-path-note"/>
   </label>
   <small id="vault-path-note">이 방법은 <strong>브라우저가 있는 컴퓨터가 아니라 AgentOS가 실행 중인 컴퓨터</strong>의 폴더를 서버가 직접 읽습니다. 다른 에이전트가 쓰고 있는 Agent Vault도 안전하게 가져옵니다(기억 데이터베이스는 SQLite로 일관되게 복사). 같은 규칙(Markdown·JSON, 숨김·바이너리·5MB 초과 제외, 심볼릭 링크는 따라가지 않음)을 적용하고, 이 AgentOS의 내부 폴더는 읽지 않습니다.</small>
   <div className="vault-form-actions"><button type="submit" disabled={!available||busy||phase!=='select'||!folderPath.trim().startsWith('/')}>폴더 읽기</button></div>
  </form>}
  {mode==='browser'&&<div className={'vault-dropzone'+(dragging?' vault-dropzone-active':'')} onDragOver={event=>{event.preventDefault();if(!dragging)setDragging(true);}} onDragLeave={()=>setDragging(false)} onDrop={event=>void drop(event)}>
   <p>폴더나 압축 파일을 여기로 끌어 놓거나 고르세요.</p>
   <div className="vault-upload-picks">
    <label className="vault-upload-pick">
     <span>폴더 고르기</span>
     <input ref={input} type="file" multiple disabled={!available||busy} aria-describedby="vault-upload-rules" onChange={event=>{const list=[...event.target.files??[]];if(list.length)choose(folderSelection(list.map(file=>({path:file.webkitRelativePath||file.name,file}))));}}/>
    </label>
    <label className="vault-archive-pick">
     <span>압축 파일 고르기 (.zip · .tar.gz · .tar)</span>
     <input ref={archiveInput} type="file" accept=".zip,.tar,.tgz,.tar.gz,.gz,application/zip,application/gzip,application/x-tar" disabled={!available||busy} aria-describedby="vault-upload-rules" onChange={event=>{const file=event.target.files?.[0];if(file)chooseArchive(file);}}/>
    </label>
   </div>
   <small id="vault-upload-rules">Markdown(.md)·JSON과 Agent Vault 데이터베이스(.agent-vault/memory.db)만 가져옵니다. 숨김 파일·폴더(.git, .obsidian 등), node_modules, 이미지 같은 바이너리, 5MB를 넘는 파일, 심볼릭 링크는 뺍니다. 한 번에 최대 {agentVaultUploadLimits.files.toLocaleString()}개 · 200MB. 파일이 많으면 브라우저가 한 파일(tar.gz)로 압축해 올리고 서버가 풉니다. ZIP은 일반(deflate) 압축만 됩니다.</small>
  </div>}
  {reading&&<p role="status" className="muted">폴더를 읽는 중…</p>}
  {mode==='path'&&phase==='uploading'&&<p role="status" className="muted">이 Mac에서 폴더를 읽고 복사하는 중입니다. 파일이 많으면 몇십 초 걸립니다…</p>}
  {error!==null&&<p role="alert" className="error">{describeUploadError(error)}</p>}

  {mode==='browser'&&selection&&summary&&<div className="vault-upload-preview" aria-labelledby="vault-upload-preview-heading">
   <h3 id="vault-upload-preview-heading">올릴 내용{selection.name?<> · <code>{selection.name}</code></>:null}</h3>
   <dl className="facts vault-facts">
    <dt>폴더 안 파일</dt><dd>{selection.files.length.toLocaleString()}개 · {bytes(summary.total)}</dd>
    <dt>올릴 파일</dt><dd>{uploadable.length.toLocaleString()}개 · {bytes(summary.size)}</dd>
    <dt>구조</dt><dd>{summary.layout.layout==='agent-vault'?'Agent Vault ('+[summary.layout.projects.length?'프로젝트 '+summary.layout.projects.length+'개':'',summary.layout.shared?'공유 지식 '+summary.layout.shared+'개':'',summary.layout.user?'user/ '+summary.layout.user+'개':'',summary.layout.database?'기억 데이터베이스':''].filter(Boolean).join(' · ')+')':'일반 Markdown 폴더'}</dd>
    <dt>Markdown 노트</dt><dd>{summary.layout.notes.toLocaleString()}개{summary.layout.legacy?' (이전 형식 일지 '+summary.layout.legacy+'개 포함)':''}</dd>
    <dt>빼는 파일</dt><dd>{selection.files.length-uploadable.length?(selection.files.length-uploadable.length).toLocaleString()+'개':'없음'}</dd>
   </dl>
   {summary.reasons.length>0&&<details className="vault-upload-skipped"><summary>빼는 파일 보기</summary><ul>{summary.reasons.map(([reason,files])=><li key={reason}><strong>{reason}</strong> {files.length}개<span className="muted"> — {files.slice(0,3).map(file=>file.path).join(', ')}{files.length>3?' …':''}</span></li>)}</ul></details>}
   {summary.problem&&<p role="alert" className="error">{summary.problem}</p>}
   {phase==='select'&&<>
    <label className="field-row vault-check"><input type="checkbox" checked={packing} disabled={!canPack} onChange={event=>setPacked(event.target.checked)}/>한 파일로 압축해서 올리기{uploadable.length>=archiveThreshold?' (파일이 많아 권장)':''}</label>
    <div className="vault-form-actions"><button type="button" disabled={!available||!!summary.problem||busy} onClick={()=>void upload()}>올리기 ({uploadable.length.toLocaleString()}개)</button><button type="button" className="secondary" onClick={()=>void reset()}>다시 고르기</button></div>
   </>}
  </div>}
  {mode==='browser'&&archive&&<ArchivePreview archive={archive} phase={phase} available={available} busy={busy} uploadArchiveFile={uploadArchiveFile} reset={reset}/>}

  {mode==='browser'&&progress&&session&&(phase==='uploading'||phase==='extracting'||phase==='uploaded'||phase==='planning')&&<UploadProgress summary={summary} session={session} progress={progress} phase={phase} selection={selection} uploadable={uploadable} left={left} cancelled={cancelled}/>}
  {phase==='extracting'&&<p role="status" className="muted">서버가 압축을 풀고 파일을 확인하는 중…</p>}

  {mode==='browser'&&session&&!scan&&phase!=='uploading'&&phase!=='done'&&phase!=='applying'&&(left.length>0||databaseMissing)&&<SkippedReport left={left} databaseMissing={databaseMissing}/>}
  {showScan&&<ScanPreview scan={scan} mode={mode} left={left}/>}

  {session&&(phase==='uploaded'||phase==='planning')&&!plan&&<div className="vault-upload-next">
   <p className="muted">원래 구조와 프로젝트 그대로 가져옵니다. 없는 프로젝트는 새로 만듭니다.</p>
   <div className="vault-form-actions"><button type="button" disabled={phase!=='uploaded'} onClick={()=>void makePlan()}>미리보기 만들기</button><button type="button" className="secondary" disabled={phase!=='uploaded'} onClick={()=>void reset()}>취소하고 지우기</button></div>
  </div>}
  {phase==='planning'&&<p role="status" className="muted">무엇을 가져올지 확인하는 중… (파일이 많으면 몇 분 걸립니다)</p>}

  {plan&&phase!=='applying'&&phase!=='done'&&<PlanPreview plan={plan} notWritten={notWritten} all={all} setAll={setAll} own={own} setOwn={setOwn} resolved={resolved} confirmed={confirmed} setConfirmed={setConfirmed} writes={writes} phase={phase} apply={apply} reset={reset}/>}
  {job&&(phase==='applying'||job.state==='running')&&<JobProgress job={job}/>}

  {result&&phase==='done'&&<ImportResult result={result} job={job} reset={reset}/>}
 </section>;
}

export function PlanTable({items,total,caption}:{items:{path:string;kind:keyof typeof kindLabels;title:string|null;target:string|null;outcome:string;reason:string|null;ref:string|null;error:string|null}[];total:number;caption:string}){
 if(!items.length)return null;
 return <div className="table-scroll"><table className="table-stack table-stack-early vault-upload-table"><caption>{caption} ({total>200?'앞의 200개 / 전체 '+total.toLocaleString()+'개':total+'개'})</caption>
  <thead><tr><th>파일</th><th>종류</th><th>들어갈 곳</th><th>결과</th><th>설명</th></tr></thead>
  <tbody>{items.slice(0,200).map(item=><tr key={item.path}>
   <td className="cell-wide"><span className="cell-title">{item.title??item.path}</span>{item.title&&<small>{item.path}</small>}</td>
   <td data-label="종류" className="nowrap">{kindLabels[item.kind]}</td>
   <td data-label="들어갈 곳">{item.ref??item.target??'—'}</td>
   <td data-label="결과" className="nowrap">{actionLabels[item.outcome as AgentVaultUploadAction]??item.outcome}</td>
   <td data-label="설명">{item.error??item.reason??'—'}</td>
  </tr>)}</tbody></table></div>;
}
