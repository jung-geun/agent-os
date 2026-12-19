import {execFile} from 'node:child_process';
import {existsSync,realpathSync} from 'node:fs';
import {lstat,mkdir,open,readdir,readlink,realpath,rename,stat,statfs,writeFile} from 'node:fs/promises';
import {basename,dirname,extname,isAbsolute,join,resolve} from 'node:path';
import {promisify} from 'node:util';
import {AppError} from '@agent-os/contracts';
import {fsLimits,type FsEntry,type FsListResponse,type FsPlace,type FsPlacesResponse,type FsPreview,type FsVolume} from '@agent-os/contracts/disk-explorer';
import {documentFormatOf,documentPreview} from './native-documents.ts';
import type {DiskScans} from './disk-scan.ts';

/*
 * 파일 탐색기 · 디스크 탐색기 server side (docs/disk-explorer.md): folder lists, previews, places and volumes, Trash and Finder.
 * The owner may look anywhere on the disk; AgentOS private state is listed (marked protected) but never entered, previewed, scanned
 * by name or moved. Moving to the Trash is the only removal there is: no route deletes anything for good, and system folders, the
 * home folder itself, its standard folders, mount points and every folder that holds AgentOS state are refused.
 */

const run=promisify(execFile);
export const insidePath=(base:string,path:string)=>path===base||path.startsWith(base.endsWith('/')?base:base+'/');
const imageTypes:Readonly<Record<string,string>>={png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',bmp:'image/bmp',ico:'image/x-icon',avif:'image/avif',svg:'image/svg+xml'};
const textTypes:Readonly<Record<string,string>>={json:'application/json',md:'text/markdown',html:'text/html',css:'text/css',csv:'text/csv',xml:'application/xml',yaml:'text/yaml',yml:'text/yaml',ts:'text/typescript',tsx:'text/typescript',js:'text/javascript',py:'text/x-python',sh:'text/x-shellscript',swift:'text/x-swift'};
/** Folders that are never moved to the Trash, nor anything inside them. */
const systemTrees=['/System','/bin','/sbin','/usr','/dev','/etc','/private/etc','/private/var/db','/Library/Apple','/proc','/sys','/boot'];
/** Folders that are never moved themselves (what is inside may be). */
const systemFolders=['/','/Library','/Applications','/Users','/Volumes','/private','/private/var','/var','/tmp','/private/tmp','/opt','/opt/homebrew','/cores','/home','/root','/mnt','/media','/srv'];

export interface DiskExplorerOptions{
 /** The user's home (os.homedir()): the default place, never moved itself. */
 home:string;
 /** AgentOS private state: listed, never entered, previewed or moved. */
 privateRoots:readonly string[];
 /** AgentOS folders that must stay (its home with releases and runtime): not moved, nor any folder holding them. */
 keepRoots:readonly string[];
 workspace?:string;
 scans:DiskScans;
 platform?:NodeJS.Platform;
 /** Test hooks: move to the Trash and show in Finder. */
 trash?:(path:string)=>Promise<void>;
 reveal?:(path:string)=>Promise<void>;
}

/** A path and its real form (symlinks of the folders above resolved); both are checked against the protected roots. */
function withReal(roots:readonly string[]){
 const all=new Set<string>();
 for(const root of roots){all.add(resolve(root));try{all.add(realpathSync(root));}catch{/* not there yet */}}
 return [...all];
}

export class DiskExplorer{
 private readonly privateRoots:string[];private readonly keepRoots:string[];
 readonly platform:NodeJS.Platform;
 constructor(private readonly options:DiskExplorerOptions){
  this.privateRoots=withReal(options.privateRoots);this.keepRoots=withReal([...options.keepRoots,...options.privateRoots]);
  this.platform=options.platform??process.platform;
 }
 get scans(){return this.options.scans;}
 isPrivate(path:string){return this.privateRoots.some(root=>insidePath(root,path));}
 /** An absolute, normalized path (the home when empty). */
 absolute(value:string|undefined){
  const text=(value??'').trim();
  if(!text)return this.options.home;
  const expanded=text==='~'?this.options.home:text.startsWith('~/')?join(this.options.home,text.slice(2)):text;
  if(!isAbsolute(expanded)||expanded.includes('\0'))throw new AppError('invalid_input','절대 경로가 필요합니다: '+text,422);
  return resolve(expanded);
 }
 /** A folder or file to enter or read: it must exist and neither it nor its real path may be AgentOS private state. */
 async readable(value:string|undefined){
  const path=this.absolute(value);
  if(this.isPrivate(path))throw new AppError('forbidden','AgentOS 보호 경로라 열 수 없습니다.',403);
  let real:string;
  try{real=await realpath(path);}catch(error){throw notFound(error,path);}
  if(this.isPrivate(real))throw new AppError('forbidden','AgentOS 보호 경로라 열 수 없습니다.',403);
  return {path,real};
 }

 async places():Promise<FsPlacesResponse>{
  const home=this.options.home,places:FsPlace[]=[{id:'home',label:'홈',path:home,icon:'home'}];
  for(const [id,label,name,icon] of [['desktop','데스크톱','Desktop','desktop'],['documents','문서','Documents','documents'],['downloads','다운로드','Downloads','downloads']] as const)
   if(await isFolder(join(home,name)))places.push({id,label,path:join(home,name),icon});
  if(this.platform==='darwin'&&await isFolder('/Applications'))places.push({id:'applications',label:'응용 프로그램',path:'/Applications',icon:'applications'});
  if(this.options.workspace&&await isFolder(this.options.workspace))places.push({id:'workspace',label:'AgentOS 작업 공간',path:this.options.workspace,icon:'workspace'});
  return {home,platform:this.platform,canScanRoot:true,places,volumes:await this.volumes()};
 }
 async volumes():Promise<FsVolume[]>{
  const volumes:FsVolume[]=[],root=await volume('/', '/',true);
  let rootName=this.platform==='darwin'?'Macintosh HD':'/';
  const others:string[]=[];
  if(this.platform==='darwin'){
   for(const entry of await readdir('/Volumes',{withFileTypes:true}).catch(()=>[])){
    const path='/Volumes/'+entry.name;
    if(entry.isSymbolicLink()){if(await readlink(path).catch(()=>'')==='/')rootName=entry.name;continue;}
    if(entry.isDirectory())others.push(path);
   }
  }
  if(root)volumes.push({...root,name:rootName});
  for(const path of others){const item=await volume(path,basename(path),false);if(item)volumes.push(item);}
  return volumes;
 }

 async list(value:string|undefined,{hidden=false,sort='name',order='asc'}:{hidden?:boolean;sort?:'name'|'size'|'kind'|'modified';order?:'asc'|'desc'}={}):Promise<FsListResponse>{
  const {real}=await this.readable(value);
  const info=await stat(real);
  if(!info.isDirectory())throw new AppError('invalid_input','폴더가 아닙니다: '+real,422);
  let names:string[];
  try{names=await readdir(real);}catch(error){throw denied(error,real);}
  const shown=hidden?names:names.filter(name=>!name.startsWith('.'));
  const entries=await mapLimit(shown,32,async name=>{
   const path=join(real,name),st=await lstat(path).catch(()=>null);
   if(!st)return null;
   const kind=st.isDirectory()?'dir':st.isSymbolicLink()?'symlink':st.isFile()?'file':'other';
   const entry:FsEntry={name,path,kind,size:kind==='dir'?null:st.size,modified:st.mtimeMs,hidden:name.startsWith('.')};
   if(kind==='symlink')entry.target=await readlink(path).catch(()=>'');
   if(this.isPrivate(path))entry.protected=true;
   if(kind==='dir'&&st.dev!==info.dev)entry.mount=true;
   return entry;
  });
  const items=entries.filter((entry):entry is FsEntry=>!!entry);
  const factor=order==='desc'?-1:1,collator=new Intl.Collator('ko',{numeric:true,sensitivity:'base'});
  const kindOf=(entry:FsEntry)=>entry.kind==='dir'?'0':entry.kind+'.'+extname(entry.name).toLowerCase();
  items.sort((a,b)=>{
   const by=sort==='size'?(a.size??-1)-(b.size??-1):sort==='modified'?(a.modified??0)-(b.modified??0):sort==='kind'?collator.compare(kindOf(a),kindOf(b)):0;
   return (by||collator.compare(a.name,b.name))*factor;
  });
  return {path:real,parent:real==='/'?null:dirname(real),entries:items.slice(0,fsLimits.listEntries),truncated:items.length>fsLimits.listEntries,total:items.length,hiddenCount:names.length-shown.length};
 }

 async preview(value:string|undefined):Promise<FsPreview>{
  const {real}=await this.readable(value);
  const st=await stat(real);
  if(st.isDirectory()){const count=await readdir(real).then(list=>list.length,()=>-1);return {kind:'folder',path:real,entries:count};}
  if(!st.isFile())return {kind:'none',path:real,size:null,reason:'일반 파일이 아닙니다.'};
  const ext=extname(real).slice(1).toLowerCase();
  if(imageTypes[ext])return st.size<=fsLimits.rawImageBytes?{kind:'image',path:real,size:st.size,mime:imageTypes[ext]!,url:'/api/fs/raw?path='+encodeURIComponent(real)}
   :{kind:'none',path:real,size:st.size,reason:'미리보기에는 너무 큰 이미지입니다.'};
  const format=documentFormatOf(basename(real));
  if(format&&!['text','html','markdown','csv','json'].includes(format)){
   const result=await documentPreview(real,fsLimits.previewDocumentChars);
   return result.ok?{kind:'document',path:real,size:st.size,label:result.label,text:result.text,more:result.more}:{kind:'none',path:real,size:st.size,reason:'문서를 읽지 못했습니다: '+result.reason};
  }
  const head=await readHead(real,fsLimits.previewTextBytes);
  if(head.includes(0))return {kind:'none',path:real,size:st.size,reason:'텍스트가 아닌 파일입니다.'};
  const text=new TextDecoder('utf-8').decode(head);
  if((text.match(/\uFFFD/g)?.length??0)>Math.max(4,text.length/100))return {kind:'none',path:real,size:st.size,reason:'텍스트가 아닌 파일입니다.'};
  return {kind:'text',path:real,size:st.size,text:head.length<st.size?text.replace(/\uFFFD$/,''):text,more:head.length<st.size,mime:textTypes[ext]??'text/plain'};
 }
 /** An image's bytes for the preview pane (images only). */
 async raw(value:string|undefined){
  const {real}=await this.readable(value);
  const ext=extname(real).slice(1).toLowerCase(),type=imageTypes[ext];
  if(!type)throw new AppError('invalid_input','이미지 파일만 보낼 수 있습니다.',422);
  const st=await stat(real);
  if(!st.isFile())throw new AppError('invalid_input','일반 파일이 아닙니다.',422);
  if(st.size>fsLimits.rawImageBytes)throw new AppError('too_large','미리보기에는 너무 큰 이미지입니다.',413);
  return {type,body:await readHead(real,st.size)};
 }

 /** Why a path may not go to the Trash, or null. */
 trashRefusal(path:string,real:string):string|null{
  const home=resolve(this.options.home),forms=[path,real];
  if(forms.some(form=>this.isPrivate(form)))return 'AgentOS 보호 경로입니다.';
  if(forms.some(form=>this.keepRoots.some(root=>insidePath(root,form)||insidePath(form,root))))return 'AgentOS가 쓰는 폴더(또는 그것을 담은 폴더)입니다.';
  if(forms.some(form=>systemTrees.some(root=>insidePath(root,form))||systemFolders.includes(form)))return '시스템 폴더입니다.';
  if(forms.some(form=>insidePath(form,home)))return '홈 폴더(또는 그것을 담은 폴더)입니다.';
  const standard=['Desktop','Documents','Downloads','Library','Applications','Movies','Music','Pictures','Public'].map(name=>join(home,name));
  if(forms.some(form=>standard.includes(form)))return '홈의 기본 폴더입니다.';
  if(forms.some(form=>/^\/Volumes\/[^/]+$/.test(form)))return '볼륨(마운트 지점)입니다.';
  if(this.options.workspace&&forms.some(form=>withReal([this.options.workspace!]).some(root=>insidePath(form,root))))return 'AgentOS 작업 공간(또는 그것을 담은 폴더)입니다.';
  return null;
 }
 async trash(value:string):Promise<{path:string;trashed:true}>{
  const path=this.absolute(value);
  // The folder above is resolved (a path through a symlinked folder); the last part stays as it is, so a symlink moves as a link.
  const parent=await realpath(dirname(path)).catch(error=>{throw notFound(error,path);});
  const real=join(parent,basename(path));
  const st=await lstat(real).catch(error=>{throw notFound(error,path);});
  const target=st.isSymbolicLink()?real:await realpath(real).catch(()=>real);
  const refusal=this.trashRefusal(path,real)??(target!==real?this.trashRefusal(target,target):null);
  if(refusal)throw new AppError('forbidden','휴지통으로 옮길 수 없습니다: '+refusal,403);
  await (this.options.trash??(item=>moveToTrash(item,this.platform,this.options.home)))(real);
  this.options.scans.removed(real);
  if(real!==path)this.options.scans.removed(path);
  return {path:real,trashed:true};
 }
 async reveal(value:string):Promise<{path:string}>{
  const path=this.absolute(value);
  if(this.isPrivate(path))throw new AppError('forbidden','AgentOS 보호 경로입니다.',403);
  await lstat(path).catch(error=>{throw notFound(error,path);});
  if(this.options.reveal){await this.options.reveal(path);return {path};}
  if(this.platform!=='darwin')throw new AppError('unsupported','Finder는 macOS에서만 열 수 있습니다.',501);
  await run('/usr/bin/open',['-R',path],{timeout:10_000});
  return {path};
 }
}

/** macOS: /usr/bin/trash (macOS 15+) or Finder through AppleScript; Linux: the freedesktop Trash in the same volume. */
export async function moveToTrash(path:string,platform:NodeJS.Platform,home:string){
 if(platform==='darwin'){
  if(existsSync('/usr/bin/trash')){await run('/usr/bin/trash',[path],{timeout:60_000});return;}
  await run('/usr/bin/osascript',['-e','on run argv','-e','tell application "Finder" to delete (POSIX file (item 1 of argv) as alias)','-e','end run',path],{timeout:60_000});
  return;
 }
 if(platform==='linux'){
  const trash=join(process.env.XDG_DATA_HOME||join(home,'.local/share'),'Trash');
  await mkdir(join(trash,'files'),{recursive:true});await mkdir(join(trash,'info'),{recursive:true});
  let name=basename(path),index=1;
  while(existsSync(join(trash,'files',name)))name=basename(path)+'.'+(++index);
  await writeFile(join(trash,'info',name+'.trashinfo'),'[Trash Info]\nPath='+encodeURI(path)+'\nDeletionDate='+new Date().toISOString().slice(0,19)+'\n');
  await rename(path,join(trash,'files',name)).catch(error=>{throw new AppError('unsupported','휴지통과 다른 볼륨이라 옮기지 못했습니다: '+(error as Error).message,409);});
  return;
 }
 throw new AppError('unsupported','이 운영체제에서는 휴지통 이동을 지원하지 않습니다.',501);
}

async function volume(path:string,name:string,root:boolean):Promise<FsVolume|null>{
 try{
  const info=await statfs(path),total=info.blocks*info.bsize,free=info.bavail*info.bsize;
  return {path,name,total,used:Math.max(0,total-info.bfree*info.bsize),free,root};
 }catch{return null;}
}
async function isFolder(path:string){return (await stat(path).catch(()=>null))?.isDirectory()??false;}
async function readHead(path:string,bytes:number){
 const handle=await open(path,'r');
 try{const buffer=Buffer.alloc(bytes);const {bytesRead}=await handle.read(buffer,0,bytes,0);return buffer.subarray(0,bytesRead);}finally{await handle.close();}
}
async function mapLimit<T,R>(items:readonly T[],limit:number,work:(item:T)=>Promise<R>):Promise<R[]>{
 const out:R[]=new Array(items.length);let next=0;
 await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(next<items.length){const index=next++;out[index]=await work(items[index]!);}}));
 return out;
}
function notFound(error:unknown,path:string){
 const code=(error as NodeJS.ErrnoException)?.code;
 return code==='EACCES'||code==='EPERM'?denied(error,path):new AppError('not_found','없는 경로입니다: '+path,404);
}
function denied(error:unknown,path:string){
 const code=(error as NodeJS.ErrnoException)?.code;
 if(code==='EACCES'||code==='EPERM')return new AppError('permission_denied','읽을 권한이 없습니다(macOS 전체 디스크 접근 권한이 필요할 수 있음): '+path,403);
 return new AppError('not_found','폴더를 읽지 못했습니다: '+path,404);
}
