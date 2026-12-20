/*
 * One thread of a disk-size scan (disk-scan.ts). It runs synchronous readdir + lstat on its own thread, so a scan neither waits on nor
 * fills the libuv thread pool the control server uses for everything else; several of these walk different folders at once.
 * Erasable TypeScript and node: imports only: Node loads this file itself (type stripping) when no loader is installed.
 *
 *   in  {type:'task', node, path, mode:'list'|'walk', quiet}
 *   out {type:'listed', …}   mode list: this folder's entries (files summed, subfolders returned for new tasks)
 *       {type:'progress', …} mode walk: deltas while walking the whole subtree, then {type:'walked', …}
 * Allocated size (blocks × 512, like du). Symlinks are never followed; folders on another device (a mount) are not entered; files with
 * more than one hard link are reported by device:inode so the scan counts them once.
 */
import {parentPort,workerData} from 'node:worker_threads';
import {lstatSync,readdirSync} from 'node:fs';

interface Setup{protectedRoots:readonly string[];devs:number[];skip:string[];bigMin:number;bigKeep:number;folderFiles:number}
const setup=workerData as Setup;
const devs=new Set(setup.devs),skip=new Set(setup.skip);
type Big=[path:string,bytes:number,modified:number];
type Hard=[key:string,bytes:number];
// Same ordering as Rust's UTF-8 path tie-breaker; arrival order depends on scheduling.
const bigOrder=(a:Big,b:Big)=>b[1]-a[1]||Buffer.compare(Buffer.from(a[0]),Buffer.from(b[0]));

const join=(dir:string,name:string)=>dir==='/'?'/'+name:dir+'/'+name;
const port=parentPort!;

function list(node:number,path:string){
 let names:string[];
 try{names=readdirSync(path);}catch(error){port.postMessage({type:'listed',node,denied:true,code:(error as NodeJS.ErrnoException).code??'error',dirs:[],files:[],others:[],mounts:[],bytes:0,fileCount:0,otherFiles:{count:0,bytes:0},hard:[],big:[],entries:0});return;}
 const dirs:{name:string;bytes:number;modified:number;skip:boolean}[]=[],files:{name:string;bytes:number;size:number;modified:number}[]=[];
 const others:{name:string;kind:'symlink'|'other';bytes:number;size:number;modified:number}[]=[],mounts:string[]=[],hard:Hard[]=[],big:Big[]=[];
 let bytes=0,fileCount=0;
 for(const name of names){
  const full=join(path,name),st=lstatSync(full,{throwIfNoEntry:false});
  if(!st)continue;
  const alloc=st.blocks*512;
  if(st.isDirectory()){
   if(!devs.has(st.dev)){mounts.push(name);continue;}
   dirs.push({name,bytes:alloc,modified:st.mtimeMs,skip:skip.has(full)});continue;
  }
  fileCount++;
  if(st.isFile()&&st.nlink>1)hard.push([st.dev+':'+st.ino,alloc]);else bytes+=alloc;
  if(st.isFile()){files.push({name,bytes:alloc,size:st.size,modified:st.mtimeMs});if(alloc>=setup.bigMin)big.push([full,alloc,st.mtimeMs]);}
  else others.push({name,kind:st.isSymbolicLink()?'symlink':'other',bytes:alloc,size:st.size,modified:st.mtimeMs});
 }
 files.sort((a,b)=>b.bytes-a.bytes);
 const shown=files.slice(0,setup.folderFiles),rest=files.slice(setup.folderFiles);
 port.postMessage({type:'listed',node,denied:false,dirs,files:shown,others:others.slice(0,setup.folderFiles),mounts,bytes,fileCount,
  otherFiles:{count:rest.length,bytes:rest.reduce((sum,file)=>sum+file.bytes,0)},hard,big:big.sort(bigOrder).slice(0,setup.bigKeep),entries:names.length});
}

function walk(node:number,root:string,quiet:boolean){
 const stack=[root];
 let bytes=0,files=0,dirs=0,entries=0,mounts=0,hard:Hard[]=[],big:Big[]=[],denied:string[]=[],threshold=setup.bigMin,last=Date.now();
 const flush=(type:'progress'|'walked')=>{
  port.postMessage({type,node,bytes,files,dirs,entries,mounts,hard,big,denied});
  bytes=0;files=0;dirs=0;entries=0;mounts=0;hard=[];big=[];denied=[];last=Date.now();
 };
 let local:Big[]=[];
 while(stack.length){
  const dir=stack.pop()!,hide=quiet||setup.protectedRoots.some(base=>dir===base||dir.startsWith(base.endsWith('/')?base:base+'/'));
  let names:string[];
  try{names=readdirSync(dir);}catch{denied.push(dir);continue;}
  for(const name of names){
   const full=join(dir,name),st=lstatSync(full,{throwIfNoEntry:false});
   if(!st)continue;
   entries++;
   const alloc=st.blocks*512;
   if(st.isDirectory()){
    if(!devs.has(st.dev)){mounts++;continue;}
    if(skip.has(full))continue;
    bytes+=alloc;dirs++;stack.push(full);continue;
   }
   files++;
   if(st.isFile()&&st.nlink>1)hard.push([st.dev+':'+st.ino,alloc]);else bytes+=alloc;
   if(!hide&&alloc>=threshold&&st.isFile()){
    const item:Big=[full,alloc,st.mtimeMs];big.push(item);local.push(item);
    // Keep only this thread's top files: past twice the limit, the smallest are dropped and the bar for new ones rises.
    if(local.length>setup.bigKeep*2){local.sort(bigOrder);local=local.slice(0,setup.bigKeep);threshold=Math.max(threshold,local.at(-1)![1]);}
   }
  }
  if(entries>=4000||Date.now()-last>=200)flush('progress');
 }
 flush('walked');
}

port.on('message',(message:{type:'task';node:number;path:string;mode:'list'|'walk';quiet?:boolean})=>{
 if(message.type!=='task')return;
 try{if(message.mode==='list')list(message.node,message.path);else walk(message.node,message.path,!!message.quiet);}
 catch(error){port.postMessage({type:'failed',node:message.node,reason:error instanceof Error?error.message:String(error)});}
});
