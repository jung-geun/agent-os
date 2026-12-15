import {agentVaultDatabaseFiles,agentVaultUnreadableReason,agentVaultUploadLimits,type AgentVaultArchiveFormat,type AgentVaultFolderScan,type AgentVaultUploadSession} from '@agent-os/contracts/agent-vault';
import {api} from './api.ts';
import {base,base64,readPickedFile,retryRateLimited,type Picked,type Skipped} from './agent-vault-upload.tsx';
import {gzipTar,sendArchive} from './agent-vault-upload-archive.ts';

/** The panel's state setters the upload flows below write to. */
export interface UploadFlow {
 cancelled:{current:boolean};
 setProgress:(value:{files:number;bytes:number;skipped:number;sent:number;total:number;wait:number|null}|null)=>void;
 setPhase:(value:'select'|'uploading'|'extracting'|'uploaded')=>void;
 setSession:(value:AgentVaultUploadSession|null)=>void;
 setError:(value:unknown)=>void;
 setScan:(value:AgentVaultFolderScan|null)=>void;
 setLeft:(value:Skipped[])=>void;
}

/** Sends a byte stream as the session's archive, then lets Control unpack it. */
export async function sendAndExtract({cancelled,setProgress,setPhase}:UploadFlow,id:string,stream:ReadableStream<Uint8Array>,done:{files:number;bytes:number;skipped:number;sent:number;total:number}){
 const stopped=()=>cancelled.current;
 const sent=await sendArchive(stream,(offset,piece)=>retryRateLimited(()=>api(base+'/'+id+'/archive',{offset,data:base64(piece)}),{stopped,onWait:ms=>setProgress({...done,wait:Math.ceil(ms/1000)})}),
  {stopped,onSent:value=>{done.sent=value;setProgress({...done,wait:null});}});
 if(sent<0||cancelled.current)return null;
 setPhase('extracting');
 return api<AgentVaultFolderScan>(base+'/'+id+'/extract',{bytes:sent});
};

export async function uploadArchiveFile(flow:UploadFlow,archive:{file:File;format:AgentVaultArchiveFormat}){
 const {cancelled,setProgress,setPhase,setSession,setError,setScan}=flow;
  cancelled.current=false;setError(null);setPhase('uploading');
 let created:AgentVaultUploadSession|null=null;
 try{
  created=await api<AgentVaultUploadSession>(base+'/archive',{name:archive.file.name.replace(/\.(?:tar\.gz|tgz|tar|zip)$/i,'').slice(0,200)||undefined,format:archive.format,bytes:archive.file.size});
  setSession(created);
  const done={files:0,bytes:0,skipped:0,sent:0,total:archive.file.size};setProgress({...done,wait:null});
  const found=await sendAndExtract(flow,created.id,archive.file.stream(),done);
  if(!found){await api(base+'/'+created.id,undefined,'DELETE').catch(()=>undefined);setSession(null);setProgress(null);setPhase('select');return;}
  setScan(found);setSession(found.session);setPhase('uploaded');
 }catch(caught){
  setError(caught);setPhase('select');
  if(created)await api(base+'/'+created.id,undefined,'DELETE').catch(()=>undefined);
  setSession(null);
 }
}

export async function uploadPacked(flow:UploadFlow,selection:{name:string|null;files:Picked[]},files:Picked[],total:number,onCreated:(session:AgentVaultUploadSession)=>void){
 const {cancelled,setProgress,setPhase,setSession,setLeft,setScan}=flow;
 // One tar.gz packed while it uploads: the -wal of the vault database goes along so Control can copy the database consistently.
 const wal=selection.files.find(file=>file.path===agentVaultDatabaseFiles[0]+'-wal'&&file.file.size<=agentVaultUploadLimits.databaseBytes);
 const list=wal&&files.some(file=>file.path===agentVaultDatabaseFiles[0])?[...files,wal]:files;
 const created=await api<AgentVaultUploadSession>(base+'/archive',{...selection.name?{name:selection.name.slice(0,200)}:{},format:'tar.gz',files:list.length});
 onCreated(created);setSession(created);
 const done={files:0,bytes:0,skipped:0,sent:0,total};setProgress({...done,wait:null});
 const skipped:Skipped[]=[];
 const stream=gzipTar(list.map(picked=>({path:picked.path,size:picked.file.size,lastModified:Math.max(0,Math.round(picked.file.lastModified||0)),
  read:async()=>{const read=await readPickedFile(picked.file);return read.ok?new Uint8Array(read.data):null;}})),
  {onFile:(index,size)=>{done.files++;if(size===null){done.skipped++;skipped.push({path:list[index]!.path,reason:agentVaultUnreadableReason});}else done.bytes+=size;}});
 const found=await sendAndExtract(flow,created.id,stream,done);
 if(!found){await api(base+'/'+created.id,undefined,'DELETE').catch(()=>undefined);setSession(null);setProgress(null);setPhase('select');return;}
 setLeft(skipped);setScan(found);setSession(found.session);setPhase('uploaded');
}
