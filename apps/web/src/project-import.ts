import {looksLikePrivateKey,noneLeftOut,planProjectImport,projectImportLimits,projectImportQuota,projectImportRoutes,type ProjectImportBatchResult,type ProjectImportCreate,type ProjectImportCreated,
 type ProjectImportExclusion,type ProjectImportOnConflict,type ProjectImportOptions,type ProjectImportPlan,type ProjectImportProgress,type ProjectImportResult,type ProjectImportStatus} from '@agent-os/contracts/project-import';
import {api,ApiError} from './api.ts';

/*
 * Sending a folder of this computer into a project (docs/project-import.md), without any screen: what was picked, the preview of
 * what would be sent, and the upload. The screen is folder-upload.tsx. Nothing leaves this computer before
 * `ProjectFolderUpload.go()`; the names of files that are left out never do.
 */

export interface PickedFile {/** Relative to the picked folder, `/` separators. */path:string;file:File}
export interface PickedFolder {name:string;files:PickedFile[]}

/** The files of an `<input type="file" webkitdirectory>`: the folder's own name becomes the name, the rest the relative paths. */
export function pickedFolder(list:Iterable<File>):PickedFolder|null{
 const files=[...list].map(file=>({path:file.webkitRelativePath||file.name,file}));
 if(!files.length)return null;
 const first=files[0]!.path.split('/')[0]!,shared=files.every(item=>item.path.startsWith(first+'/'));
 return {name:shared?first:'',files:shared?files.map(item=>({...item,path:item.path.slice(first.length+1)})):files};
}

export interface ImportPreview {
 options:ProjectImportOptions;
 /** What will be sent, in order. */
 send:{path:string;size:number;file:File}[];bytes:number;
 /** By reason: how many files stay behind and the outermost folders (or single files) they are in. */
 leftOut:{reason:ProjectImportExclusion;files:number;roots:string[]}[];
 /** Entries the server refuses. They are left out only when the owner says so. */
 refused:ProjectImportPlan['rejected'];
 over:boolean;
}

/** Reads the first bytes of the files that would be sent and returns those that hold a private key. Reads locally only. */
export async function findPrivateKeys(files:readonly PickedFile[],stopped:()=>boolean=()=>false):Promise<Set<File>>{
 const found=new Set<File>(),queue=files.filter(item=>item.file.size>0);
 let next=0;
 await Promise.all(Array.from({length:8},async()=>{
  for(let item=queue[next++];item&&!stopped();item=queue[next++]){
   // A file that cannot be read now is reported when it is sent.
   const head=await item.file.slice(0,projectImportLimits.sniffBytes).arrayBuffer().catch(()=>null);
   if(head&&looksLikePrivateKey(new Uint8Array(head)))found.add(item.file);
  }
 }));
 return found;
}

/** The preview: the same plan the server enforces, with what is left out gathered by its outermost folder. */
export function previewImport(folder:PickedFolder,options:ProjectImportOptions,privateKeys:ReadonlySet<File>=new Set()):ImportPreview{
 const plan=planProjectImport(folder.files.map(item=>({path:item.path,size:item.file.size})),options);
 const groups=new Map<ProjectImportExclusion,{files:number;roots:Set<string>}>();
 const leave=(reason:ProjectImportExclusion,root:string)=>{
  const group=groups.get(reason)??{files:0,roots:new Set<string>()};
  group.files++;group.roots.add(root);groups.set(reason,group);
 };
 for(const item of plan.dropped)leave(item.reason,item.root+(item.folder?'/':''));
 const send:ImportPreview['send']=[];
 let bytes=0;
 for(const item of plan.accepted){
  const file=folder.files[item.index]!.file;
  if(privateKeys.has(file)){leave('secret-content',item.path);continue;}
  send.push({path:item.path,size:item.size,file});bytes+=item.size;
 }
 return {options,send,bytes,leftOut:[...groups].map(([reason,group])=>({reason,files:group.files,roots:[...group.roots].sort()})),refused:plan.rejected,
  over:send.length>projectImportQuota.maxFiles||bytes>projectImportQuota.maxTotalBytes};
}

export interface UploadProgress {phase:'starting'|'sending'|'finishing';files:number;filesTotal:number;bytes:number;bytesTotal:number;/** The connection was lost and is tried again. */retrying:boolean}
/** A picked file changed, vanished or cannot be read: the copy would not be what the owner saw, so the folder is picked again. */
export class PickedFileChanged extends Error{constructor(readonly path:string){super('고른 뒤에 바뀌었거나 읽을 수 없는 파일이 있습니다: '+path+'. 폴더를 다시 고르세요.');}}
export class UploadCancelled extends Error{constructor(){super('올리기를 취소했습니다.');}}
/** The project already has some of the files: `go('skip')` or `go('overwrite')` says what to do with them. */
export class UploadConflict extends Error{}
/** The server no longer knows this upload (it was quiet for too long, or AgentOS restarted): `go()` cannot continue it. */
export const uploadLost=(error:unknown)=>error instanceof ApiError&&error.status===404;

type Request=<T>(path:string,body?:unknown,method?:string)=>Promise<T>;
export interface UploadOptions {projectId?:string|undefined;onProgress?(progress:UploadProgress):void;/** Tests replace these. */request?:Request;wait?(ms:number):Promise<void>;/** Tries per request before the upload stops. */tries?:number}

const base64=(view:Uint8Array):string=>{let binary='';for(let at=0;at<view.length;at+=0x8000)binary+=String.fromCharCode(...view.subarray(at,at+0x8000));return btoa(binary);};
/** Lost connection, request limit or a passing server error; a full disk (507) is not one: it waits for the owner. */
const passing=(error:unknown)=>error instanceof ApiError?error.status===429||error.status>=500&&error.status!==507||error.code==='offset_mismatch':error instanceof TypeError;

/**
 * One upload of a preview. `go()` sends everything and resolves with what was written; when it rejects (files already there, lost
 * connection, full disk) another `go()` continues from what the server has, and `cancel()` removes what was sent.
 */
export class ProjectFolderUpload{
 private id:string|null=null;
 private received:number[]=[];
 private stopped=false;
 private running:Promise<ProjectImportResult>|null=null;
 private onConflict:ProjectImportOnConflict='refuse';
 private readonly request:Request;
 private readonly send:ImportPreview['send'];
 private readonly bytesTotal:number;
 private readonly body:ProjectImportCreate;
 constructor(preview:ImportPreview,name:string,private readonly options:UploadOptions={}){
  this.request=options.request??api;
  this.send=preview.send;
  this.bytesTotal=preview.bytes;
  const leftOut=noneLeftOut();
  for(const group of preview.leftOut)leftOut[group.reason]+=group.files;
  leftOut.refused+=preview.refused.length;
  this.body={name,...options.projectId?{projectId:options.projectId}:{},options:preview.options,files:preview.send.map(item=>({path:item.path,size:item.size})),leftOut};
 }
 go(onConflict?:'skip'|'overwrite'):Promise<ProjectImportResult>{
  if(this.stopped)return Promise.reject(new UploadCancelled());
  if(onConflict)this.onConflict=onConflict;
  return this.running??=this.run().catch(error=>{throw this.stopped?new UploadCancelled():error;}).finally(()=>{this.running=null;});
 }
 private report(phase:UploadProgress['phase'],retrying=false){
  this.options.onProgress?.({phase,retrying,files:phase==='starting'?0:this.send.filter((item,index)=>(this.received[index]??0)>=item.size).length,filesTotal:this.send.length,
   bytes:this.received.reduce((sum,value)=>sum+value,0),bytesTotal:this.bytesTotal});
 }
 private check(){if(this.stopped)throw new UploadCancelled();}
 /** Tries a request again after a passing problem; `known` looks first whether the lost answer was a success. */
 private async retry<T>(phase:UploadProgress['phase'],work:()=>Promise<T>,known:()=>Promise<T|null>):Promise<T>{
  for(let attempt=1;;attempt++){
   try{return (attempt>1?await known():null)??await work();}
   catch(error){
    this.check();
    if(!passing(error)||attempt>=(this.options.tries??6))throw error;
    this.report(phase,true);
    const ms=error instanceof ApiError&&error.retryAfterMs?Math.min(60_000,error.retryAfterMs):Math.min(15_000,500*2**attempt);
    await(this.options.wait??(delay=>new Promise<void>(done=>{setTimeout(done,delay);})))(ms);
    this.check();
   }
  }
 }
 /** Where the server is with every file; the server's word replaces ours. A file it left out for its content needs nothing more. */
 private async sync(id:string){
  const {files}=await this.request<ProjectImportProgress>(projectImportRoutes.files(id));
  this.received=files.map(file=>file.dropped?file.size:file.received);
 }
 private async run():Promise<ProjectImportResult>{
  if(this.id){
   const {result}=await this.request<ProjectImportStatus>(projectImportRoutes.one(this.id));
   if(result)return result;
   await this.sync(this.id);
  }else{
   this.report('starting');
   // Not tried again by itself: an answer that was lost may have left an upload behind, which then ends by itself.
   const made=await this.request<ProjectImportCreated>(projectImportRoutes.create,this.body);
   this.id=made.import.id;
   // Cancelled while the answer was on its way: only now is there something to remove.
   if(this.stopped){await this.remove();throw new UploadCancelled();}
   if(made.files.length!==this.send.length||made.files.some((file,index)=>file.path!==this.send[index]!.path||file.size!==this.send[index]!.size)){
    await this.cancel();throw new Error('서버가 확인한 목록이 화면과 다릅니다. 페이지를 새로 고친 뒤 다시 시도하세요.');
   }
   this.received=this.send.map(()=>0);
   if(made.conflicts.count&&this.onConflict==='refuse')throw new UploadConflict('프로젝트에 같은 파일이 '+made.conflicts.count+'개 있습니다. 예: '+made.conflicts.sample.slice(0,3).join(', '));
  }
  const id=this.id;
  this.check();this.report('sending');
  for(;;){
   const items=await this.nextBatch();
   this.check();
   if(!items.length)break;
   const sent=await this.retry<ProjectImportBatchResult['items']>('sending',async()=>(await this.request<ProjectImportBatchResult>(projectImportRoutes.files(id),{items})).items,
    // The parts may have arrived although the answer did not: the loop reads on from what the server has.
    async()=>{await this.sync(id);return [];});
   for(const item of sent)this.received[item.index]=item.dropped?this.send[item.index]!.size:item.received;
   this.check();this.report('sending');
  }
  this.report('finishing');
  try{
   const {result}=await this.retry('finishing',()=>this.request<ProjectImportStatus>(projectImportRoutes.commit(id),{onConflict:this.onConflict}),
    async()=>{const status=await this.request<ProjectImportStatus>(projectImportRoutes.one(id));return status.result?status:null;});
   if(!result)throw new Error('올리기를 마쳤지만 결과를 받지 못했습니다.');
   return result;
  }catch(error){throw error instanceof ApiError&&error.code==='import_conflict'?new UploadConflict(error.message):error;}
 }
 /** The next parts, at most one request's worth, read from the picked files now. */
 private async nextBatch(){
  const items:{index:number;offset:number;data:string}[]=[];
  let room:number=projectImportLimits.batchBytes;
  for(let index=0;index<this.send.length&&items.length<projectImportLimits.batchItems;index++){
   const {path,size,file}=this.send[index]!;
   for(let offset=this.received[index]!;offset<size&&items.length<projectImportLimits.batchItems;){
    const length=Math.min(projectImportLimits.chunkBytes,size-offset);
    if(length>room)return items;
    const data=await file.slice(offset,offset+length).arrayBuffer().catch(()=>null);
    if(!data||data.byteLength!==length||file.size!==size)throw new PickedFileChanged(path);
    items.push({index,offset,data:base64(new Uint8Array(data))});
    offset+=length;room-=length;
   }
  }
  return items;
 }
 private async remove(){
  const id=this.id;
  this.id=null;
  if(id)await this.request(projectImportRoutes.one(id),undefined,'DELETE').catch(error=>{if(!uploadLost(error))throw error;});
 }
 /** Stops sending and removes what the server has of it. Files that are already in the project stay. */
 async cancel():Promise<void>{this.stopped=true;await this.remove();}
}
