// Fake /api/fs answers for the 파일 탐색기 and 디스크 탐색기 in a browser (disk-explorer-browser.test.ts, ui-window-audit-fixtures.ts):
// a fake home with big folders (one still being counted), a folder of many small files, big files, a protected AgentOS folder,
// a long name, a text file and an image. Sizes are made up (fake values).
import {fsCategoryOf,type FsEntry,type FsListResponse,type FsPlacesResponse,type FsPreview,type FsScanItem,type FsScanResponse} from '@agent-os/contracts/disk-explorer';

const home='/Users/owner',GB=1e9,MB=1e6,t0=Date.UTC(2026,11,9,3,0,0);
export const fakeFsHome=home;
const long='아주 긴 이름의 프로젝트 폴더 — 2026 분기 보고서 초안과 그래프 원본을 전부 모아 둔 곳 (fake)';
type Spec=[name:string,kind:'dir'|'file',bytes:number,done?:boolean,extra?:Partial<FsScanItem>];
const folders:Record<string,Spec[]>={
 [home]:[
  ['Movies','dir',312.4*GB],['Library','dir',184.16*GB,false],['code','dir',121.9*GB],['Downloads','dir',42.7*GB],['Documents','dir',12.3*GB],
  [long,'dir',3.2*GB],['.cache','dir',8.4*GB],['Pictures','dir',26.8*GB],['Applications','dir',4.1*GB],['Library-old.sparsebundle','dir',2.2*GB],
  ['backup-2025.dmg','file',18.4*GB],['notes.md','file',4096],['photo.png','file',2.1*MB],['archive.zip','file',740*MB],
  ['AgentOS-private','dir',1.4*GB,true,{protected:true}],
 ],
 [home+'/code']:[
  ['agentos-next','dir',38.2*GB],['node_modules','dir',21.5*GB],['experiments','dir',14.1*GB],['DerivedData','dir',31.7*GB,false],['data.sqlite','file',4.3*GB],['README.md','file',2048],
 ],
};
for(let index=0;index<40;index++)folders[home]!.push(['small-'+String(index).padStart(2,'0')+'.log','file',(41-index)*30*MB]);

const items=(path:string):FsScanItem[]=>(folders[path]??[['a','dir',2*GB],['b.txt','file',3*MB]] as Spec[]).map(([name,kind,bytes,done=true,extra])=>({
 name,path:path+'/'+name,kind,category:fsCategoryOf(name,kind),bytes,done,files:kind==='dir'?Math.round(bytes/MB):1,modified:t0,...extra,
}));
export function fakeScan(path:string):FsScanResponse{
 const list=items(path).sort((a,b)=>b.bytes-a.bytes),bytes=list.reduce((sum,item)=>sum+item.bytes,0),done=list.every(item=>item.done);
 const big=[['backup-2025.dmg',18.4*GB],['code/data.sqlite',4.3*GB],['Movies/trip-2026.mov',9.8*GB],['Library/Containers/vm.img',64*GB],['Downloads/installer.pkg',1.2*GB],['archive.zip',740*MB]] as const;
 return {id:'scan-fake',root:home,path,state:done?'done':'running',startedAt:t0,elapsedMs:12_400,
  totals:{bytes,files:412_345,dirs:51_230,denied:path===home?3:0,mounts:1,entries:463_575},
  folder:{path,bytes,done,files:list.reduce((sum,item)=>sum+item.files,0),items:list.length+(path===home?12:0)},
  items:list,otherFiles:path===home?{count:12,bytes:3.1*MB}:{count:0,bytes:0},
  bigFiles:big.filter(([name])=>path===home||(home+'/'+name).startsWith(path+'/')).toSorted((a,b)=>b[1]-a[1]).map(([name,size])=>({path:home+'/'+name,name:name.split('/').at(-1)!,bytes:size,modified:t0,category:fsCategoryOf(name,'file')})),
  deniedPaths:path===home?[home+'/Library/Mail',home+'/Library/Safari',home+'/.Trash']:[],deeper:true};
}
export function fakeList(path:string,hidden:boolean):FsListResponse{
 const all:FsEntry[]=items(path).map((item,index)=>({name:item.name,path:item.path,kind:item.kind,size:item.kind==='dir'?null:item.bytes,modified:t0-index*86_400_000,hidden:item.name.startsWith('.'),
  ...item.protected?{protected:true}:{}}));
 all.push({name:'latest','path':path+'/latest',kind:'symlink',size:12,modified:t0,hidden:false,target:'code/agentos-next'});
 const shown=hidden?all:all.filter(entry=>!entry.hidden);
 return {path,parent:path==='/'?null:path.slice(0,path.lastIndexOf('/'))||'/',entries:shown,truncated:false,total:shown.length,hiddenCount:all.length-shown.length};
}
export const fakePlaces:FsPlacesResponse={home,platform:'darwin',canScanRoot:true,
 places:[{id:'home',label:'홈',path:home,icon:'home'},{id:'desktop',label:'데스크톱',path:home+'/Desktop',icon:'desktop'},{id:'documents',label:'문서',path:home+'/Documents',icon:'documents'},
  {id:'downloads',label:'다운로드',path:home+'/Downloads',icon:'downloads'},{id:'applications',label:'응용 프로그램',path:'/Applications',icon:'applications'},{id:'workspace',label:'AgentOS 작업 공간',path:home+'/agentos-workspace',icon:'workspace'}],
 volumes:[{path:'/',name:'Macintosh HD',total:2e12,used:1.2e12,free:0.8e12,root:true},{path:'/Volumes/Backup',name:'Backup',total:4e12,used:1.1e12,free:2.9e12,root:false}]};
// 1×1 PNG (fake image).
export const fakePng=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==','base64');
export function fakePreview(path:string):FsPreview{
 if(path.endsWith('.md'))return {kind:'text',path,size:4096,text:'# 메모 (fake)\n\n- 디스크 정리할 것: Library/Caches, DerivedData\n- 큰 파일: backup-2025.dmg\n'.repeat(4),more:false,mime:'text/markdown'};
 if(path.endsWith('.png'))return {kind:'image',path,size:2.1*MB,url:'/api/fs/raw?path='+encodeURIComponent(path),mime:'image/png'};
 if(!/\.[a-z0-9]+$/i.test(path))return {kind:'folder',path,entries:42};
 return {kind:'none',path,size:18.4*GB,reason:'텍스트가 아닌 파일입니다.'};
}
/** Answers one fake /api/fs request: the JSON body, a Buffer for /api/fs/raw, or null when the path is not an /api/fs route. */
export function fakeFsAnswer(method:string,pathname:string,query:URLSearchParams,body:unknown):unknown{
 const path=query.get('path')??home;
 if(pathname==='/api/fs/places')return fakePlaces;
 if(pathname==='/api/fs/list')return fakeList(path,query.get('hidden')==='1');
 if(pathname==='/api/fs/preview')return fakePreview(path);
 if(pathname==='/api/fs/raw')return fakePng;
 if(pathname==='/api/fs/scan'&&method==='POST')return {id:'scan-fake',path:(body as {path?:string})?.path??home,reused:true};
 if(/^\/api\/fs\/scan\/[^/]+$/.test(pathname))return method==='DELETE'?{id:'scan-fake',state:'cancelled'}:fakeScan(path);
 if(pathname==='/api/fs/trash')return {path:(body as {path:string}).path,trashed:true};
 if(pathname==='/api/fs/reveal')return {path:(body as {path:string}).path};
 return null;
}
