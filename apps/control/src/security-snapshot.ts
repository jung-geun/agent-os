import {constants} from 'node:fs';
import {open,opendir,realpath} from 'node:fs/promises';
import {join} from 'node:path';
import {Worker} from 'node:worker_threads';
import {lockfileKind,manifestNames,unsupportedLockfiles,type LockfileInput,type ParseOutcome} from './security-lockfiles.ts';
import type {ParseJob} from './security-parse-worker.ts';
import type {WorkflowContext,WorkflowInput,WorkflowOutcome} from './security-workflows.ts';

/*
 * The snapshot a 보안 점검 works on: one pass over the folder the user picked that reads lockfiles, the manifests beside them and GitHub
 * Actions workflows into memory. Everything after it uses only this copy. The walk never follows a symbolic link, never opens a
 * device or a pipe, stays on real paths inside the root, and runs nothing. What it could not look at is kept in `notChecked`.
 */
export const snapshotLimits={entries:300_000,depth:32,lockfileBytes:32*1024*1024,textBytes:1024*1024,totalBytes:256*1024*1024,paths:200_000,parseMs:60_000} as const;
/** Folders with other people's code, build output or caches: never walked. */
export const skippedFolders=new Set(['node_modules','.git','.hg','.svn','.venv','venv','__pycache__','.tox','.nox','site-packages','target','dist','build','.next','.nuxt','.cache','.gradle','.terraform','Pods','DerivedData','bower_components','.pnpm-store','.yarn','.agentos']);
export interface SnapshotFile extends LockfileInput {kind:'lockfile'|'manifest'|'workflow'}
export interface NotChecked {path:string;reason:string;kind:string}
export interface Snapshot {
 root:string;files:SnapshotFile[];
 /** Every regular file seen (relative paths), for "the file is gone" and for choosing what a code review reads. */
 paths:Map<string,number>;
 /** The walk saw the whole tree: a file that is not in `paths` does not exist. */
 complete:boolean;notChecked:NotChecked[];
}
/** A path as text that is safe to print: control, bidi and separator characters become `�`. Two files never share a shown name by it. */
export const shownPath=(path:string)=>path.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,'\ufffd');
const isWorkflow=(path:string)=>/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(path)||/(?:^|\/)action\.ya?ml$/i.test(path);

export async function takeSnapshot(root:string,signal?:AbortSignal):Promise<Snapshot>{
 const top=await realpath(root),out:Snapshot={root:top,files:[],paths:new Map(),complete:true,notChecked:[]};
 let entries=0,bytes=0;
 const miss=(path:string,reason:string,kind='file')=>{if(out.notChecked.length<5000)out.notChecked.push({path:shownPath(path),reason,kind});};
 const incomplete=(path:string,reason:string)=>{out.complete=false;miss(path||'.',reason,'folder');};
 const walk=async(folder:string,depth:number):Promise<void>=>{
  signal?.throwIfAborted();
  if(depth>snapshotLimits.depth)return incomplete(folder,'폴더가 너무 깊음');
  const names:{name:string;type:'file'|'dir'|'link'|'other'}[]=[];
  try{
   for await(const entry of await opendir(join(top,folder))){
    if(++entries>snapshotLimits.entries){incomplete(folder,'파일이 너무 많아 나머지를 보지 못함');break;}
    names.push({name:entry.name,type:entry.isSymbolicLink()?'link':entry.isDirectory()?'dir':entry.isFile()?'file':'other'});
   }
  }catch(error){return incomplete(folder,'폴더를 열 수 없음'+((error as NodeJS.ErrnoException).code?' ('+(error as NodeJS.ErrnoException).code+')':''));}
  names.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  for(const {name,type} of names){
   const path=folder?folder+'/'+name:name,wanted=lockfileKind(path)?'lockfile':isWorkflow(path)?'workflow':(manifestNames as readonly string[]).includes(name)?'manifest':null;
   if(type==='dir'){if(!skippedFolders.has(name)&&entries<=snapshotLimits.entries)await walk(path,depth+1);continue;}
   if(type==='link'){if(wanted||Object.hasOwn(unsupportedLockfiles,name))miss(path,'링크라서 열지 않음');continue;}
   if(type!=='file')continue;
   if(out.paths.size<snapshotLimits.paths)out.paths.set(path,0);else out.complete=false;
   if(Object.hasOwn(unsupportedLockfiles,name)){miss(path,unsupportedLockfiles[name]!+' 잠금 파일은 아직 읽지 못함');continue;}
   if(!wanted)continue;
   const limit=wanted==='lockfile'||name==='go.sum'?snapshotLimits.lockfileBytes:snapshotLimits.textBytes;
   const read=await readInside(top,path,limit);
   if('reason' in read){miss(path,read.reason);continue;}
   if((bytes+=read.data.length)>snapshotLimits.totalBytes){miss(path,'읽을 양이 한도를 넘음');continue;}
   out.files.push({path,kind:wanted,text:read.data.toString('utf8')});
  }
 };
 await walk('',0);
 return out;
}
/** Reads one regular file below `root` without following links; the opened file must really lie at that path. */
export async function readInside(root:string,path:string,limit:number):Promise<{data:Buffer}|{reason:string}>{
 const full=join(root,path);
 // O_NONBLOCK: a pipe put in the file's place would otherwise wait for a writer for ever.
 const handle=await open(full,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK).catch(()=>null);
 if(!handle)return {reason:'파일을 열 수 없음'};
 try{
  const info=await handle.stat();
  if(!info.isFile())return {reason:'일반 파일이 아님'};
  if(await realpath(full).catch(()=>'')!==full)return {reason:'링크를 지나는 경로라 열지 않음'};
  if(info.size>limit)return {reason:'파일이 너무 큼 ('+Math.round(info.size/1024/1024)+'MB)'};
  const data=Buffer.alloc(info.size);let at=0;
  while(at<data.length){const {bytesRead}=await handle.read(data,at,data.length-at,at);if(!bytesRead)break;at+=bytesRead;}
  return {data:data.subarray(0,at)};
 }catch{return {reason:'파일을 읽을 수 없음'};}
 finally{await handle.close().catch(()=>{});}
}

/** Parses one batch in a thread of its own with a time and memory limit; null when it did not finish. */
const inWorker=<T>(job:ParseJob,timeoutMs:number)=>new Promise<T|null>(done=>{
 const worker=new Worker(new URL('./security-parse-worker.ts',import.meta.url),{workerData:job,execArgv:[],resourceLimits:{maxOldGenerationSizeMb:1024}});
 const finish=(value:T|null)=>{clearTimeout(timer);void worker.terminate();done(value);};
 const timer=setTimeout(()=>finish(null),timeoutMs);
 worker.once('message',value=>finish(value as T));worker.once('error',()=>finish(null));worker.once('exit',()=>finish(null));
});
const tooSlow='읽는 시간이나 메모리가 한도를 넘음';
/** Lockfiles; a file that makes the parser fail costs only itself. */
export async function parseInWorker(files:readonly LockfileInput[],timeoutMs:number=snapshotLimits.parseMs):Promise<ParseOutcome>{
 const locks=files.filter(file=>lockfileKind(file.path));
 if(!locks.length)return {files:[],failed:[]};
 const all=await inWorker<ParseOutcome>({files},timeoutMs);
 if(all)return all;
 // Something in the batch hung or ran out of memory: one lockfile at a time, so that the others still count.
 const out:ParseOutcome={files:[],failed:[]},manifests=files.filter(file=>!lockfileKind(file.path));
 for(const file of locks){
  const one=await inWorker<ParseOutcome>({files:[file,...manifests]},timeoutMs);
  if(one){out.files.push(...one.files);out.failed.push(...one.failed);}else out.failed.push({path:file.path,reason:tooSlow});
 }
 return out;
}
export async function workflowsInWorker(files:readonly WorkflowInput[],context:WorkflowContext,timeoutMs:number=snapshotLimits.parseMs):Promise<WorkflowOutcome>{
 const input=files.map(({path,text})=>({path,text})),all=await inWorker<WorkflowOutcome>({files:input,workflows:context},timeoutMs);
 if(all)return all;
 const out:WorkflowOutcome={hits:[],checked:[],failed:[]};
 for(const file of input){
  const one=await inWorker<WorkflowOutcome>({files:[file],workflows:context},timeoutMs);
  if(one){out.hits.push(...one.hits);out.checked.push(...one.checked);out.failed.push(...one.failed);}else out.failed.push({path:file.path,reason:tooSlow});
 }
 return out;
}
