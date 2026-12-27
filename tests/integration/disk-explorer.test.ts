import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync,lstatSync} from 'node:fs';
import {chmod,link,mkdir,mkdtemp,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify from 'fastify';
import {ZodError} from 'zod';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {fsCategoryOf} from '@agent-os/contracts/disk-explorer';
import {diskScanBinary} from '../../apps/control/src/disk-scan-native.ts';
import {DiskScan,DiskScans} from '../../apps/control/src/disk-scan.ts';
import {DiskExplorer} from '../../apps/control/src/disk-explorer.ts';
import {diskExplorerRoutes,registerDiskExplorerRoutes} from '../../apps/control/src/disk-explorer-routes.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {squarify,treemapItems} from '../../apps/web/src/treemap-layout.ts';

/*
 * 디스크 탐색기 server side on a fake tree in a temporary folder: sizes against `du -sk`, symlinks not followed, hard links once,
 * unreadable folders skipped and counted, a mounted disk image not crossed (macOS hdiutil), AgentOS private state counted but never
 * named, cancel and limits, the tree kept for opening folders, Trash refusals, folder lists and previews, the routes and their
 * policy, and the squarified treemap layout.
 */
const KB=1024;
let root:string,outside:string;
const write=async(path:string,bytes:number)=>{await writeFile(path,randomBytes(bytes));};
const blocks=(path:string)=>lstatSync(path).blocks*512;
const du=(path:string)=>{
 try{return Number(execFileSync('du',['-sk',path],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).split('\t')[0])*1024;}
 catch(error){return Number(String((error as {stdout?:string}).stdout??'').split('\t')[0])*1024;}
};
const finished=async(scan:DiskScan)=>{await scan.finished;return scan;};

beforeAll(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'disk-scan-fake-')));
 outside=await realpath(await mkdtemp(join(tmpdir(),'disk-scan-outside-')));
 await write(join(outside,'target.bin'),5*1024*KB);await mkdir(join(outside,'dir'));await write(join(outside,'dir','inside.bin'),5*1024*KB);
 await mkdir(join(root,'a','deep','x','y','z'),{recursive:true});
 await write(join(root,'a','one.bin'),300*KB);await write(join(root,'a','deep','x','y','z','far.bin'),200*KB);
 await mkdir(join(root,'b'));await write(join(root,'b','big.bin'),2*1024*KB);await write(join(root,'b','hard1.bin'),500*KB);
 await link(join(root,'b','hard1.bin'),join(root,'b','hard2.bin'));
 // A hard link from a folder walked whole (a/deep/x/y) to a file listed in b: still counted once.
 await link(join(root,'b','hard1.bin'),join(root,'a','deep','x','y','hard3.bin'));
 await symlink(join(outside,'target.bin'),join(root,'link-file'));await symlink(join(outside,'dir'),join(root,'link-dir'));
 await mkdir(join(root,'locked'));await write(join(root,'locked','secret.bin'),100*KB);await chmod(join(root,'locked'),0o000);
 await mkdir(join(root,'private'));await write(join(root,'private','state.bin'),1536*KB);
 await mkdir(join(root,'c'));for(let index=0;index<450;index++)await writeFile(join(root,'c','f'+index+'.txt'),'x'.repeat(10+index));
 await writeFile(join(root,'.hidden'),'hidden');await writeFile(join(root,'notes.md'),'# 메모\n안녕하세요 (fake)\n');
 await writeFile(join(root,'pixel.png'),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mN8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==','base64'));
 await writeFile(join(root,'blob.bin'),Buffer.from([0,1,2,3,0,0,255,0]));
},60_000);
afterAll(async()=>{await chmod(join(root,'locked'),0o755).catch(()=>{});await rm(root,{recursive:true,force:true});await rm(outside,{recursive:true,force:true});});

describe('disk scan',()=>{
 it('sums allocated sizes like du, never follows symlinks, counts hard links once and skips unreadable folders',async()=>{
  const scan=await finished(new DiskScan(root,{protectedRoots:[join(root,'private')],threads:3,impl:'ts'}));
  expect(scan.state).toBe('done');
  const reference=du(root);
  // du -sk also skips the unreadable folder's contents; both count blocks (512-byte units), one rounds to KB.
  expect(Math.abs(scan.totals.bytes-reference)/reference).toBeLessThan(0.01);
  // The 10MB outside the tree behind the two symlinks is not in it.
  expect(scan.totals.bytes).toBeLessThan(reference+64*KB);
  const top=scan.snapshot(root);
  const b=top.items.find(item=>item.name==='b')!;
  const a=top.items.find(item=>item.name==='a')!;
  // hard1 and hard2 (in b) and hard3 (in a) are one file: whichever folder a thread reads first carries its size, never both, never none.
  const shared=blocks(join(root,'b','hard1.bin')),inB=blocks(join(root,'b'))+blocks(join(root,'b','big.bin')),ownOfA=blocks(join(root,'a','one.bin'))+blocks(join(root,'a','deep','x','y','z','far.bin'));
  expect([inB,inB+shared]).toContain(b.bytes);
  const sharedInA=b.bytes===inB?shared:0;
  expect(a.bytes).toBeGreaterThanOrEqual(ownOfA+sharedInA);
  // Its five folders take space of their own: none on APFS, 4KB each on ext4.
  expect(a.bytes).toBeLessThan(ownOfA+sharedInA+64*KB);
  expect(top.items.find(item=>item.name==='link-file')).toMatchObject({kind:'symlink'});
  expect(top.items.find(item=>item.name==='link-file')!.bytes).toBeLessThan(8*KB);
  expect(top.items.find(item=>item.name==='link-dir')).toMatchObject({kind:'symlink'});
  expect(scan.totals.denied).toBe(1);
  expect(top.deniedPaths).toEqual([join(root,'locked')]);
  expect(top.items.find(item=>item.name==='locked')).toMatchObject({denied:1});
  expect(top.items.every(item=>item.done)).toBe(true);
  expect(top.folder).toMatchObject({path:root,done:true,bytes:scan.totals.bytes});
 },60_000);

 it('keeps the top of the tree for opening folders, lists many files as one group and finds big files',async()=>{
  const scan=await finished(new DiskScan(root,{protectedRoots:[join(root,'private')],threads:2,listDepth:3,impl:'ts'}));
  const c=scan.snapshot(join(root,'c'));
  expect(c.items.length).toBe(400);
  expect(c.otherFiles.count).toBe(50);
  expect(c.folder.items).toBe(450);
  // Depth 3 is walked whole: its folder has no items of its own and is opened with a new scan.
  const deep=scan.snapshot(join(root,'a','deep','x'));
  expect(deep.deeper).toBe(false);
  expect(scan.has(join(root,'a','deep'))).toBe(true);
  expect(scan.has(join(root,'a','deep','x'))).toBe(false);
  expect(()=>scan.snapshot(join(root,'a','deep','x','y'))).toThrow(/없는 폴더/);
  const top=scan.snapshot(root,10);
  expect(top.bigFiles[0]).toMatchObject({name:'big.bin',category:fsCategoryOf('big.bin','file')});
  expect(top.bigFiles.map(file=>file.name)).not.toContain('state.bin');
  // AgentOS private state is counted, marked and never opened.
  expect(top.items.find(item=>item.name==='private')).toMatchObject({protected:true});
  expect(top.items.find(item=>item.name==='private')!.bytes).toBeGreaterThanOrEqual(1536*KB);
  expect(()=>scan.snapshot(join(root,'private'))).toThrow(/보호/);
 },60_000);

 it('does not cross into a mounted volume',async context=>{
  if(process.platform!=='darwin')return context.skip();
  const work=await realpath(await mkdtemp(join(tmpdir(),'disk-scan-mount-'))),image=join(work,'fake.dmg'),mount=join(work,'tree','mnt');
  await mkdir(mount,{recursive:true});await write(join(work,'tree','here.bin'),100*KB);
  try{
   try{execFileSync('hdiutil',['create','-size','8m','-fs','HFS+','-volname','fakevol','-ov','-quiet',image]);execFileSync('hdiutil',['attach',image,'-mountpoint',mount,'-nobrowse','-quiet']);}
   catch{return context.skip();}
   await write(join(mount,'far.bin'),3*1024*KB);
   for(const impl of (['ts','rust'] as const)){
    if(impl==='rust'&&!existsSync(diskScanBinary))continue;
    const scan=await finished(new DiskScan(join(work,'tree'),{protectedRoots:[],threads:2,impl,...impl==='rust'?{workerUrl:new URL('./missing-fake-worker.ts',import.meta.url)}:{}}));
    expect(scan.state).toBe('done');const top=scan.snapshot();
    expect(top.items.find(item=>item.name==='mnt')).toMatchObject({mount:true,bytes:0});
    expect(scan.totals.mounts).toBe(1);
    expect(scan.totals.bytes).toBeLessThan(1024*KB);
   }
  }finally{
   try{execFileSync('hdiutil',['detach',mount,'-force','-quiet']);}catch{/* not attached */}
   await rm(work,{recursive:true,force:true});
  }
 },120_000);

 it('stops on cancel, on the entry limit and on the time limit',async()=>{
  const cancelled=new DiskScan(root,{protectedRoots:[],threads:2});cancelled.stop('cancelled','취소함');
  await cancelled.finished;expect(cancelled.state).toBe('cancelled');
  const entries=await finished(new DiskScan(root,{protectedRoots:[],threads:2,maxEntries:20,impl:'ts'}));
  expect(entries.state).toBe('limited');expect(entries.reason).toMatch(/항목 상한/);
  const time=await finished(new DiskScan(root,{protectedRoots:[],threads:2,timeMs:1,impl:'ts'}));
  expect(time.state).toBe('limited');expect(time.reason).toMatch(/시간 상한/);
  const scans=new DiskScans({protectedRoots:[join(root,'private')]});
  try{
   expect(()=>scans.start(join(root,'private'))).toThrow(/보호/);
   const first=scans.start(root);await scans.get(first.id).finished;
   // A finished scan is reused for its folder and for a folder of its tree; force counts again.
   expect(scans.start(root)).toMatchObject({id:first.id,reused:true});
   expect(scans.start(join(root,'b'))).toMatchObject({id:first.id,reused:true});
   const again=scans.start(root,true);expect(again.id).not.toBe(first.id);
   expect(()=>scans.get(first.id)).toThrow(/없거나 만료/);
   expect(scans.cancel(again.id).state).toBe('cancelled');
  }finally{scans.close();}
 },60_000);

 it('runs with 1 to 8 threads to the same total',async()=>{
  const totals=new Set<number>();
  for(const threads of [1,2,6,8]){const scan=await finished(new DiskScan(root,{protectedRoots:[],threads,listDepth:2,impl:'ts'}));expect(scan.state).toBe('done');totals.add(scan.totals.bytes+scan.totals.entries);}
  expect(totals.size).toBe(1);
 },60_000);
});

describe('file explorer service and routes',()=>{
 const owner={kind:'owner',id:'owner-fake',delegated:false};
 const setup=async()=>{
  const home=join(root,'home');await mkdir(join(home,'Documents'),{recursive:true});await write(join(home,'junk.bin'),64*KB);
  await mkdir(join(root,'agentos','current'),{recursive:true});await mkdir(join(root,'agentos','workspace'),{recursive:true});
  await symlink(join(root,'private'),join(root,'link-private')).catch(()=>{});
  const trashed:string[]=[],scans=new DiskScans({protectedRoots:[join(root,'private')]});
  const explorer=new DiskExplorer({home,privateRoots:[join(root,'private')],keepRoots:[join(root,'agentos','current')],workspace:join(root,'agentos','workspace'),scans,platform:'darwin',
   trash:async path=>{trashed.push(path);await rm(path,{recursive:true,force:true});},reveal:async()=>{}});
  return {home,explorer,scans,trashed};
 };

 it('refuses protected paths for the Trash and moves an ordinary file, shrinking a finished scan',async()=>{
  const {home,explorer,scans,trashed}=await setup();
  try{
   for(const path of [join(root,'private'),join(root,'private','state.bin'),join(root,'agentos'),join(root,'agentos','current'),join(root,'agentos','workspace'),home,join(home,'Documents'),'/',...(process.platform==='darwin'?['/System/Library','/Users','/Applications']:[]),'/usr/bin/env',join(root,'link-private','state.bin')])
    await expect(explorer.trash(path),path).rejects.toMatchObject({code:'forbidden'});
   await expect(explorer.trash(join(home,'missing.bin'))).rejects.toMatchObject({code:'not_found'});
   // A symlink to a protected folder moves as a link: the folder it points at stays where it is.
   await expect(explorer.trash(join(root,'link-private'))).resolves.toMatchObject({trashed:true});
   expect(lstatSync(join(root,'private','state.bin')).isFile()).toBe(true);
   trashed.length=0;
   const started=scans.start(home);const scan=scans.get(started.id);await scan.finished;
   const before=scan.snapshot().folder.bytes;
   await expect(explorer.trash(join(home,'junk.bin'))).resolves.toMatchObject({trashed:true});
   expect(trashed).toEqual([join(home,'junk.bin')]);
   expect(scan.snapshot().folder.bytes).toBeLessThan(before);
   expect(scan.snapshot().items.map(item=>item.name)).not.toContain('junk.bin');
  }finally{scans.close();}
 },60_000);

 it('lists folders (protected ones marked, never entered), sorts, hides dot files and previews text, images and binaries',async()=>{
  const {explorer,scans}=await setup();
  try{
   const list=await explorer.list(root);
   expect(list.entries.find(entry=>entry.name==='private')).toMatchObject({kind:'dir',protected:true});
   expect(list.entries.find(entry=>entry.name==='link-file')).toMatchObject({kind:'symlink',target:join(outside,'target.bin')});
   expect(list.entries.map(entry=>entry.name)).not.toContain('.hidden');expect(list.hiddenCount).toBe(1);
   expect((await explorer.list(root,{hidden:true})).entries.map(entry=>entry.name)).toContain('.hidden');
   const bySize=(await explorer.list(root,{sort:'size',order:'desc'})).entries.filter(entry=>entry.kind==='file');
   expect(bySize.map(entry=>entry.size)).toEqual([...bySize.map(entry=>entry.size)].sort((x,y)=>y!-x!));
   await expect(explorer.list(join(root,'private'))).rejects.toMatchObject({code:'forbidden'});
   await expect(explorer.list(join(root,'link-private'))).rejects.toMatchObject({code:'forbidden'});
   await expect(explorer.preview(join(root,'private','state.bin'))).rejects.toMatchObject({code:'forbidden'});
   await expect(explorer.list(join(root,'locked'))).rejects.toMatchObject({code:'permission_denied'});
   expect(await explorer.preview(join(root,'notes.md'))).toMatchObject({kind:'text',text:expect.stringContaining('안녕하세요')});
   expect(await explorer.preview(join(root,'pixel.png'))).toMatchObject({kind:'image',mime:'image/png'});
   expect(await explorer.preview(join(root,'blob.bin'))).toMatchObject({kind:'none'});
   expect(await explorer.preview(join(root,'c'))).toMatchObject({kind:'folder',entries:450});
   expect((await explorer.raw(join(root,'pixel.png'))).type).toBe('image/png');
   await expect(explorer.raw(join(root,'notes.md'))).rejects.toMatchObject({code:'invalid_input'});
   await expect(explorer.list('relative/path')).rejects.toMatchObject({code:'invalid_input'});
  }finally{scans.close();}
 },60_000);

 it('serves the owner only, through routes the agent policy denies',async()=>{
  for(const [method,path] of diskExplorerRoutes)expect(agentRoutePolicy(method,path),method+' '+path).toBe('deny');
  const {explorer,scans}=await setup(),app=Fastify();
  try{
   app.setErrorHandler((error,_request,reply)=>{
    if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
    if(error instanceof ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
    return reply.code(500).send({error:{code:'internal',message:String(error)}});
   });
   const auth={ownerPrincipal:async(headers:Headers)=>{if(headers.get('x-fake-owner')!=='1')throw new AppError('unauthorized','sign in',401);return owner;},
    requireOwnerMutation:async(headers:Headers)=>{if(headers.get('x-fake-csrf')!=='fake-csrf')throw new AppError('forbidden','csrf',403);return owner;}} as never;
   registerDiskExplorerRoutes(app,{explorer,auth});await app.ready();
   const headers={'x-fake-owner':'1'};
   expect((await app.inject({url:'/api/fs/list?path='+encodeURIComponent(root)})).statusCode).toBe(401);
   const list=await app.inject({url:'/api/fs/list?path='+encodeURIComponent(root),headers});
   expect(list.statusCode).toBe(200);expect(list.headers['cache-control']).toBe('no-store');
   expect((await app.inject({method:'POST',url:'/api/fs/scan',headers,payload:{path:root}})).statusCode).toBe(403);
   const started=await app.inject({method:'POST',url:'/api/fs/scan',headers:{...headers,'x-fake-csrf':'fake-csrf'},payload:{path:root}});
   expect(started.statusCode).toBe(200);
   const id=started.json().id as string;await scans.get(id).finished;
   const snapshot=await app.inject({url:'/api/fs/scan/'+id+'?path='+encodeURIComponent(join(root,'b')),headers});
   expect(snapshot.json()).toMatchObject({state:'done',path:join(root,'b')});
   expect((await app.inject({url:'/api/fs/scan/'+id+'?path='+encodeURIComponent(join(root,'private')),headers})).statusCode).toBe(403);
   const raw=await app.inject({url:'/api/fs/raw?path='+encodeURIComponent(join(root,'pixel.png')),headers});
   expect(raw.headers['content-type']).toBe('image/png');expect(String(raw.headers['content-security-policy'])).toContain('sandbox');
   expect((await app.inject({method:'POST',url:'/api/fs/trash',headers:{...headers,'x-fake-csrf':'fake-csrf'},payload:{path:'/'}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/fs/trash',headers:{...headers,'x-fake-csrf':'fake-csrf'},payload:{path:root,extra:1}})).statusCode).toBe(422);
  }finally{await app.close();scans.close();}
 },60_000);
});

describe('squarified treemap',()=>{
 const random=(seed:number)=>()=>{seed=(seed*1664525+1013904223)%4294967296;return seed/4294967296;};
 it('gives every item an area in proportion to its value, covering the rectangle without overlaps',()=>{
  const next=random(7);
  for(const [count,width,height] of [[1,300,200],[2,500,120],[7,800,520],[40,640,900],[120,1000,600]] as const){
   const items=Array.from({length:count},(_,index)=>({key:'k'+index,value:Math.round(next()**3*1e9)+1}));
   const cells=squarify(items,{x:10,y:20,width,height}),total=items.reduce((sum,item)=>sum+item.value,0);
   expect(cells.length).toBe(count);
   const area=cells.reduce((sum,cell)=>sum+cell.width*cell.height,0);
   expect(Math.abs(area-width*height)).toBeLessThan(1e-6*width*height);
   for(const cell of cells){
    expect(Math.abs(cell.width*cell.height/(width*height)-cell.value/total)).toBeLessThan(1e-9);
    expect(cell.x).toBeGreaterThanOrEqual(10-1e-9);expect(cell.y).toBeGreaterThanOrEqual(20-1e-9);
    expect(cell.x+cell.width).toBeLessThanOrEqual(10+width+1e-6);expect(cell.y+cell.height).toBeLessThanOrEqual(20+height+1e-6);
   }
   for(let i=0;i<cells.length;i++)for(let j=i+1;j<cells.length;j++){
    const a=cells[i]!,b=cells[j]!,overlap=Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));
    expect(overlap).toBeLessThan(1e-6);
   }
  }
 });
 it('keeps cells near square and leaves out empty items',()=>{
  const cells=squarify(Array.from({length:24},(_,index)=>({key:String(index),value:24-index})),{x:0,y:0,width:900,height:600});
  const ratios=cells.map(cell=>Math.max(cell.width/cell.height,cell.height/cell.width));
  expect(ratios.reduce((sum,ratio)=>sum+ratio,0)/ratios.length).toBeLessThan(2.2);
  expect(squarify([{key:'a',value:0},{key:'b',value:-1}],{x:0,y:0,width:10,height:10})).toEqual([]);
  expect(squarify([{key:'a',value:1}],{x:0,y:0,width:0,height:10})).toEqual([]);
 });
 it('groups the many small items into one cell',()=>{
  const items=[{value:600},{value:300},...Array.from({length:50},()=>({value:1}))];
  const {shown,rest}=treemapItems(items,{maxCells:10,minShare:0.01});
  expect(shown.map(item=>item.value)).toEqual([600,300]);
  expect(rest).toEqual({count:50,value:50});
  expect(treemapItems([{value:10},{value:0.01}],{minShare:0.01}).rest).toBeNull();
 });
});
