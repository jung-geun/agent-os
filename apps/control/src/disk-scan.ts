import {randomUUID} from 'node:crypto';
import {lstatSync} from 'node:fs';
import {availableParallelism} from 'node:os';
import {basename} from 'node:path';
import {diskScanBinary,diskScanUnavailable,startDiskScanChild,type DiskScanFailure} from './disk-scan-native.ts';
import {Worker} from 'node:worker_threads';
import {AppError} from '@agent-os/contracts';
import {fsCategoryOf,fsLimits,type FsEntryKind,type FsScanItem,type FsScanResponse,type FsScanState} from '@agent-os/contracts/disk-explorer';

/*
 * Folder sizes for the 디스크 탐색기 (docs/disk-explorer.md). A scan walks one folder with a few worker threads (disk-scan-worker.ts:
 * synchronous readdir + lstat on their own threads — measured faster than `du -sk` and than async fs on the server's thread pool):
 *   - the top `listDepth` levels are read folder by folder ("list" tasks), so the scan keeps a tree there: every folder of it has its
 *     items with sizes and can be opened without a new scan; deeper folders are walked whole by one thread ("walk" tasks);
 *   - sizes are allocated bytes (blocks × 512, like du), growing while the walk goes on; a folder is `done` when all below it is;
 *   - same device only (a mount is listed, not entered), symlinks never followed, a file with several hard links counted once
 *     (device:inode), unreadable folders skipped and counted, AgentOS private state counted but never listed or named in big files;
 *   - limits: time and entries (state 'limited'), cancel (state 'cancelled'), at most `scanMaxRunning` at once (the oldest stops).
 * Finished scans stay in memory `scanCacheMs` for the same folder or any folder inside its tree.
 */

interface FileItem{name:string;kind:FsEntryKind;bytes:number;modified:number}
interface Node{
 id:number;parent:Node|null;name:string;path:string;depth:number;bytes:number;files:number;denied:number;modified:number|null;
 pending:number;done:boolean;listed:boolean;mode:'list'|'walk';protected:boolean;children:Node[];items:FileItem[];mounts:string[];otherFiles:{count:number;bytes:number};
}
type Big=[path:string,bytes:number,modified:number];
type Hard=[key:string,bytes:number];
const bigOrder=(a:Big,b:Big)=>b[1]-a[1]||Buffer.compare(Buffer.from(a[0]),Buffer.from(b[0]));
type Listed={type:'listed';node:number;denied:boolean;dirs:{name:string;bytes:number;modified:number;skip:boolean}[];files:{name:string;bytes:number;modified:number}[];
 others:{name:string;kind:'symlink'|'other';bytes:number;modified:number}[];mounts:string[];bytes:number;fileCount:number;otherFiles:{count:number;bytes:number};hard:Hard[];big:Big[];entries:number};
type Walked={type:'progress'|'walked';node:number;bytes:number;files:number;dirs:number;entries:number;mounts:number;hard:Hard[];big:Big[];denied:string[]};
type Message=Listed|Walked|{type:'failed';node:number;reason:string};

export interface DiskScanOptions{
 /** Folders counted but never listed or named (AgentOS private state). */
 protectedRoots:readonly string[];
 threads?:number;listDepth?:number;maxNodes?:number;timeMs?:number;maxEntries?:number;bigMin?:number;
 platform?:NodeJS.Platform;
 /** Test hook: the worker module. */
 workerUrl?:URL;
 impl?:'ts'|'rust';
 /** Trusted host/test wiring; never taken from a request or a setting. */
 binary?:string;nativeIdleMs?:number;onFallback?:(reason:DiskScanFailure)=>void;onNativeSuccess?:()=>void;
}

const inside=(base:string,path:string)=>path===base||path.startsWith(base.endsWith('/')?base:base+'/');

export class DiskScan{
 readonly id=randomUUID();
 readonly startedAt=Date.now();
 state:FsScanState='running';
 reason:string|undefined;
 finishedAt:number|null=null;
 get root():Node{return this.byId[0]!;}
 private readonly nodes=new Map<string,Node>();
 private readonly byId:Node[]=[];
 private readonly lists:Node[]=[];
 private walks:Node[]=[];
 private walkAt=0;
 private readonly workers:{worker:Worker;busy:Node|null}[]=[];
 private readonly seen=new Set<string>();
 private big:Big[]=[];
 private bigFloor=0;
 private readonly deniedPaths:string[]=[];
 totals={bytes:0,files:0,dirs:0,denied:0,mounts:0,entries:0};
 private closeChild:(()=>void)|undefined;
 private timer:NodeJS.Timeout|undefined;
 private readonly listDepth:number;private readonly maxNodes:number;private readonly maxEntries:number;
 readonly finished:Promise<void>;
 private resolveFinished!:()=>void;
 constructor(rootPath:string,private readonly options:DiskScanOptions){
  this.listDepth=options.listDepth??4;this.maxNodes=options.maxNodes??60_000;this.maxEntries=options.maxEntries??fsLimits.scanEntries;
  this.finished=new Promise(resolve=>{this.resolveFinished=resolve;});
  const st=lstatSync(rootPath,{throwIfNoEntry:false});
  if(!st)throw new AppError('not_found','폴더가 없습니다: '+rootPath,404);
  if(!st.isDirectory())throw new AppError('invalid_input','폴더가 아닙니다: '+rootPath,422);
  this.node(null,basename(rootPath)||rootPath,rootPath,st.mtimeMs);
  this.add(this.root,st.blocks*512,0);
  const threads=Math.max(1,Math.min(options.threads??Math.min(6,Math.max(2,availableParallelism()-2)),8));
  const timeMs=options.timeMs??fsLimits.scanTimeMs,deadline=this.startedAt+timeMs;
  const limit=()=>this.stop('limited','시간 상한에 닿아 멈췄습니다.');
  let nativeTimedOut:(()=>void)|undefined;
  this.timer=setTimeout(()=>{nativeTimedOut?.();limit();},Math.max(0,deadline-Date.now())).unref();
  const startTs=()=>this.startTs(rootPath,st.dev,threads);
  if(options.impl==='ts'){startTs();return;}
  let fellBack=false;
  const fallback=(reason:DiskScanFailure)=>{
   if(this.state!=='running'||fellBack)return;
   fellBack=true;nativeTimedOut=undefined;
   this.closeChild?.();this.closeChild=undefined;
   options.onFallback?.(reason);
   // Discard even a well-formed prefix of a bad stream. Keep the id, original deadline and finished promise.
   this.nodes.clear();this.byId.length=0;this.seen.clear();this.big=[];this.bigFloor=0;this.deniedPaths.length=0;
   this.totals={bytes:0,files:0,dirs:0,denied:0,mounts:0,entries:0};
   this.node(null,basename(rootPath)||rootPath,rootPath,st.mtimeMs);
   this.add(this.root,st.blocks*512,0);
   if(Date.now()<deadline)startTs();else limit();
  };
  const binary=options.binary??diskScanBinary,unavailable=diskScanUnavailable(binary);
  if(unavailable){fallback(unavailable);return;}
  nativeTimedOut=()=>fallback('timeout');
  // The child gets a small grace for its cooperative time-limit record and close before the hard deadline.
  const nativeMs=Math.max(0,deadline-Date.now()-Math.min(250,timeMs*0.01));
  this.root.mode=this.listDepth>0&&!this.root.protected?'list':'walk';
  try{this.closeChild=startDiskScanChild(binary,['--root',rootPath,'--threads',String(threads),'--max-items',String(this.maxEntries),
   '--max-seconds',String(nativeMs/1000),'--depth',String(this.listDepth),'--max-nodes',String(this.maxNodes),
   '--big-min',String(options.bigMin??1024*1024),'--big-keep',String(fsLimits.bigFiles),'--folder-files',String(fsLimits.folderFiles),...options.protectedRoots.flatMap(p=>['--quiet',p])],msg=>{
    const node=this.nodes.get(msg.node);
    if(this.totals.entries+msg.entries>this.maxEntries||!node||node.done||node.listed||msg.big.some(([path])=>!inside(msg.node,path))||
     (msg.type==='listed'?(node.protected||node.depth>=this.listDepth||new Set(msg.dirs.map(d=>d.name)).size!==msg.dirs.length):msg.denied.some(p=>!inside(msg.node,p))))throw Error();
    node.mode=msg.type==='listed'?'list':'walk';this.receive(null,{...msg,node:node.id});
   },state=>{
    if(state==='done'&&!this.root.done)throw Error();
    this.closeChild=undefined;nativeTimedOut=undefined;
    if(state!=='cancelled')options.onNativeSuccess?.();
    if(state==='done'||state==='cancelled')this.stop(state);else this.stop('limited',state==='items'?'항목 상한에 닿아 멈췄습니다.':'시간 상한에 닿아 멈췄습니다.');
   },fallback,options.nativeIdleMs??Math.min(10_000,Math.max(250,timeMs/2)));}catch{fallback('launch');}
 }
 private startTs(rootPath:string,dev:number,threads:number){
  const options=this.options;
  const devs=[dev],skip:string[]=[];
  // macOS: "/" is the sealed system volume and the user's data a second APFS volume joined to it by firmlinks (/Users, /Applications,
  // /private/var…). Count both as one disk, and leave out /System/Volumes, where the data volume is mounted a second time.
  if((options.platform??process.platform)==='darwin'&&rootPath==='/'){
   const data=lstatSync('/System/Volumes/Data',{throwIfNoEntry:false});if(data)devs.push(data.dev);skip.push('/System/Volumes');
  }
  for(let index=0;index<threads;index++){
   const worker=new Worker(options.workerUrl??new URL('./disk-scan-worker.ts',import.meta.url),{workerData:{devs,skip,protectedRoots:options.protectedRoots,bigMin:options.bigMin??1024*1024,bigKeep:fsLimits.bigFiles,folderFiles:fsLimits.folderFiles}});
   const slot={worker,busy:null as Node|null};
   worker.on('message',(message:Message)=>this.receive(slot,message));
   worker.on('error',(error:unknown)=>this.stop('failed','스캔 스레드 오류: '+(error instanceof Error?error.message:String(error))));
   worker.unref();
   this.workers.push(slot);
  }
  this.enqueue(this.root);
  this.pump();
 }

 private node(parent:Node|null,name:string,path:string,modified:number|null):Node{
  const node:Node={id:this.byId.length,parent,name,path,depth:parent?parent.depth+1:0,bytes:0,files:0,denied:0,modified,pending:1,done:false,listed:false,mode:'walk',
   protected:this.options.protectedRoots.some(base=>inside(base,path)),children:[],items:[],mounts:[],otherFiles:{count:0,bytes:0}};
  this.byId.push(node);this.nodes.set(path,node);
  return node;
 }
 private add(node:Node,bytes:number,files:number,denied=0){
  for(let at:Node|null=node;at;at=at.parent){at.bytes+=bytes;at.files+=files;at.denied+=denied;}
  this.totals.bytes+=bytes;this.totals.files+=files;this.totals.denied+=denied;
 }
 private enqueue(node:Node){
  node.mode=!node.protected&&node.depth<this.listDepth&&this.byId.length<this.maxNodes?'list':'walk';
  if(node.mode==='list')this.lists.push(node);else this.walks.push(node);
 }
 private pump(){
  if(this.state!=='running')return;
  for(const slot of this.workers){
   if(slot.busy)continue;
   // Folder reads first (they open the tree and are quick), then whole walks in the order found.
   const node=this.lists.pop()??(this.walkAt<this.walks.length?this.walks[this.walkAt++]:undefined);
   if(!node)break;
   if(this.walkAt>4096){this.walks=this.walks.slice(this.walkAt);this.walkAt=0;}
   slot.busy=node;
   slot.worker.postMessage({type:'task',node:node.id,path:node.path,mode:node.mode,quiet:node.protected});
  }
  if(!this.lists.length&&this.walkAt>=this.walks.length&&this.workers.every(slot=>!slot.busy))this.stop(this.state==='running'?'done':this.state);
 }
 private hard(node:Node,list:Hard[]){
  for(const [key,bytes] of list){if(this.seen.has(key))continue;this.seen.add(key);this.add(node,bytes,0);}
 }
 private bigFiles(list:Big[],node:Node){
  if(node.protected)return;
  for(const item of list)if(item[1]>=this.bigFloor&&!this.options.protectedRoots.some(base=>inside(base,item[0])))this.big.push(item);
  if(this.big.length>fsLimits.bigFiles*2){this.big.sort(bigOrder);this.big=this.big.slice(0,fsLimits.bigFiles);this.bigFloor=this.big.at(-1)![1];}
 }
 private complete(node:Node){
  for(let at:Node|null=node;at;at=at.parent){
   at.pending--;
   if(at.pending>0)break;
   at.done=true;
  }
 }
 private receive(slot:{busy:Node|null}|null,message:Message){
  if(this.state!=='running')return;
  const node=this.byId[message.node];
  if(!node)return;
  if(message.type==='failed'){if(slot)slot.busy=null;this.complete(node);this.pump();return;}
  if(message.type==='listed'){
   if(slot)slot.busy=null;
   this.totals.entries+=message.entries;
   if(message.denied){this.add(node,0,0,1);this.remember(node.path);}
   node.listed=!message.denied;
   this.add(node,message.bytes,message.fileCount);
   this.hard(node,message.hard);
   this.bigFiles(message.big,node);
   node.items=[...message.files.map(file=>({...file,kind:'file' as const})),...message.others];
   node.otherFiles=message.otherFiles;
   node.mounts=message.mounts;this.totals.mounts+=message.mounts.length;
   for(const dir of message.dirs){
    if(dir.skip)continue;
    const child=this.node(node,dir.name,node.path==='/'?'/'+dir.name:node.path+'/'+dir.name,dir.modified);
    node.children.push(child);node.pending++;
    this.totals.dirs++;
    this.add(child,dir.bytes,0);
    if(slot)this.enqueue(child);else child.mode=!child.protected&&child.depth<this.listDepth&&this.byId.length<this.maxNodes?'list':'walk';
   }
   this.complete(node);
  }else{
   this.totals.entries+=message.entries;this.totals.dirs+=message.dirs;this.totals.mounts+=message.mounts;
   this.add(node,message.bytes,message.files,message.denied.length);
   for(const path of message.denied)this.remember(path);
   this.hard(node,message.hard);
   this.bigFiles(message.big,node);
   if(message.type==='walked'){if(slot)slot.busy=null;this.complete(node);}
  }
  if(this.totals.entries>this.maxEntries){this.stop('limited','항목 상한('+this.maxEntries.toLocaleString('en-US')+'개)에 닿아 멈췄습니다.');return;}
  if(slot&&message.type!=='progress')this.pump();
 }
 private remember(path:string){
  if(this.deniedPaths.length<100&&!this.options.protectedRoots.some(base=>inside(base,path)))this.deniedPaths.push(path);
 }
 /** Stops the threads; a running scan becomes `state` (done, cancelled, limited, failed). */
 stop(state:FsScanState,reason?:string){
  if(this.state!=='running')return;
  this.state=state;this.reason=reason;this.finishedAt=Date.now();
  clearTimeout(this.timer);this.closeChild?.();this.closeChild=undefined;
  for(const slot of this.workers)void slot.worker.terminate();
  this.workers.length=0;this.lists.length=0;this.walks=[];this.walkAt=0;
  this.resolveFinished();
 }
 /**
  * Takes a path that went to the Trash out of a finished scan: a folder of its tree or a file listed in one, so the sizes above shrink.
  * False when the scan cannot tell (still running, or the path lies inside a folder walked whole): the caller drops the scan.
  */
 removed(path:string):boolean{
  if(!inside(this.root.path,path)||path===this.root.path)return false;
  if(this.state==='running')return false;
  const node=this.nodes.get(path),cut=(parent:Node,bytes:number,files:number)=>{
   for(let at:Node|null=parent;at;at=at.parent){at.bytes-=bytes;at.files-=files;}
   this.totals.bytes-=bytes;this.totals.files-=files;
   this.big=this.big.filter(item=>!inside(path,item[0]));
  };
  if(node?.parent){
   node.parent.children=node.parent.children.filter(child=>child!==node);
   for(const key of [...this.nodes.keys()])if(inside(path,key))this.nodes.delete(key);
   cut(node.parent,node.bytes,node.files);
   return true;
  }
  const slash=path.lastIndexOf('/'),parent=this.nodes.get(slash>0?path.slice(0,slash):'/'),name=path.slice(slash+1);
  const index=parent&&parent.mode==='list'?parent.items.findIndex(item=>item.name===name):-1;
  if(!parent||index<0)return false;
  const [item]=parent.items.splice(index,1);
  cut(parent,item!.bytes,1);
  return true;
 }
 /** A folder of this scan whose items it knows (the root or a listed folder of its tree). */
 has(path:string){const node=this.nodes.get(path);return !!node&&!node.protected&&node.mode==='list'&&(node.listed||this.state==='running');}
 fresh(now=Date.now()){return this.state==='running'||(this.state==='done'||this.state==='limited')&&now-(this.finishedAt??now)<fsLimits.scanCacheMs;}
 snapshot(path=this.root.path,bigCount=50):FsScanResponse{
  const node=this.nodes.get(path);
  if(!node)throw new AppError('not_found','이 스캔에 없는 폴더입니다: '+path,404);
  if(node.protected&&node!==this.root)throw new AppError('forbidden','AgentOS 보호 경로라 열 수 없습니다.',403);
  const items:FsScanItem[]=[
   ...node.children.map(child=>({name:child.name,path:child.path,kind:'dir' as const,category:fsCategoryOf(child.name,'dir'),bytes:child.bytes,done:child.done,files:child.files,modified:child.modified,
    ...child.denied?{denied:child.denied}:{},...child.protected?{protected:true}:{}})),
   ...node.items.map(item=>({name:item.name,path:node.path==='/'?'/'+item.name:node.path+'/'+item.name,kind:item.kind,category:fsCategoryOf(item.name,item.kind),bytes:item.bytes,done:true,files:1,modified:item.modified})),
   ...node.mounts.map(name=>({name,path:node.path==='/'?'/'+name:node.path+'/'+name,kind:'dir' as const,category:'system' as const,bytes:0,done:true,files:0,modified:null,mount:true})),
  ].sort((a,b)=>b.bytes-a.bytes||a.name.localeCompare(b.name));
  const scope=node===this.root?null:node.path;
  const big=[...this.big].sort(bigOrder).filter(item=>!scope||inside(scope,item[0])).slice(0,bigCount);
  return {id:this.id,root:this.root.path,path:node.path,state:this.state,startedAt:this.startedAt,elapsedMs:(this.finishedAt??Date.now())-this.startedAt,
   totals:{...this.totals},folder:{path:node.path,bytes:node.bytes,done:node.done,files:node.files,items:items.length+node.otherFiles.count},
   items,otherFiles:node.otherFiles,
   bigFiles:big.map(([file,bytes,modified])=>({path:file,name:basename(file),bytes,modified,category:fsCategoryOf(basename(file),'file')})),
   deniedPaths:this.deniedPaths.filter(denied=>inside(node.path,denied)).slice(0,30),...this.reason?{reason:this.reason}:{},
   deeper:node.mode==='list'&&!node.protected};
 }
}

/** The scans kept in memory: reuse for the same folder (or a folder inside a scan's tree), at most a few running. */
export class DiskScans{
 private readonly scans=new Map<string,DiskScan>();
 constructor(private readonly options:DiskScanOptions){}
 start(path:string,force=false,impl=this.options.impl):{id:string;path:string;reused:boolean}{
  if(this.options.protectedRoots.some(base=>inside(base,path)))throw new AppError('forbidden','AgentOS 보호 경로라 스캔할 수 없습니다.',403);
  this.prune();
  if(!force){
   const reuse=[...this.scans.values()].filter(scan=>scan.fresh()&&scan.has(path)).sort((a,b)=>b.root.depth-a.root.depth||b.root.path.length-a.root.path.length||b.startedAt-a.startedAt)[0];
   if(reuse)return {id:reuse.id,path,reused:true};
  }else for(const scan of this.scans.values())if(scan.root.path===path){scan.stop('cancelled','다시 스캔');this.scans.delete(scan.id);}
  const running=[...this.scans.values()].filter(scan=>scan.state==='running').sort((a,b)=>a.startedAt-b.startedAt);
  while(running.length>=fsLimits.scanMaxRunning)running.shift()!.stop('cancelled','다른 폴더 스캔을 시작해 멈췄습니다.');
  const scan=new DiskScan(path,{...this.options,impl});
  this.scans.set(scan.id,scan);
  return {id:scan.id,path,reused:false};
 }
 get(id:string){const scan=this.scans.get(id);if(!scan)throw new AppError('not_found','스캔이 없거나 만료되었습니다.',404);return scan;}
 cancel(id:string){const scan=this.get(id);scan.stop('cancelled','취소함');return {id,state:scan.state};}
 private prune(now=Date.now()){
  for(const scan of this.scans.values())if(!scan.fresh(now))this.scans.delete(scan.id);
  const kept=[...this.scans.values()].sort((a,b)=>b.startedAt-a.startedAt);
  for(const scan of kept.slice(fsLimits.scanMaxKept)){scan.stop('cancelled');this.scans.delete(scan.id);}
 }
 /** After a move to the Trash: scans holding the path shrink, or are dropped when they cannot tell (a new scan then counts again). */
 removed(path:string){
  for(const scan of [...this.scans.values()]){
   if(!inside(scan.root.path,path)&&!inside(path,scan.root.path))continue;
   if(scan.removed(path))continue;
   scan.stop('cancelled','휴지통으로 옮긴 항목이 있어 다시 계산합니다.');this.scans.delete(scan.id);
  }
 }
 close(){for(const scan of this.scans.values())scan.stop('cancelled');this.scans.clear();}
}
