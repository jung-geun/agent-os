import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync} from 'node:fs';
import {chmod,link,mkdir,mkdtemp,readdir,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {planProjectImport,projectImportLimits,type ProjectImportCreate} from '@agent-os/contracts/project-import';
import {ProjectImportService,type ProjectImportServiceOptions} from '../../apps/control/src/project-imports.ts';

/*
 * Project file import, the service (docs/project-import.md): nothing in a project before the commit, limits, unsafe paths, links,
 * files already there, cancel, a full disk, and a restart in the middle of an upload and of a commit.
 */
const projectId='11111111-1111-4111-8111-111111111111';
let world:string,work:string,options:ProjectImportServiceOptions,services:ProjectImportService[],audits:{type:string;payload:Record<string,unknown>}[],errors:unknown[],clock:number;

beforeEach(async()=>{
 world=await realpath(await mkdtemp(join(tmpdir(),'tarsus-project-import-')));
 work=join(world,'work');
 await mkdir(work);await mkdir(join(world,'private'));
 services=[];audits=[];errors=[];clock=Date.now();
 options={targetRoot:join(world,'workspace','project-imports'),stagingRoot:join(world,'private','staging'),journalDir:join(world,'private','journal'),protectedRoots:[join(world,'private')],
  project:async id=>id===projectId?{workDir:work,archived:false}:null,audit:async(type,payload)=>{audits.push({type,payload});},onError:error=>{errors.push(error);},now:()=>clock,freeBytes:async()=>1e12};
});
afterEach(async()=>{for(const service of services)await service.close();await rm(world,{recursive:true,force:true});});

async function open(more:Partial<ProjectImportServiceOptions>={}){const service=new ProjectImportService({...options,...more});services.push(service);await service.start();return service;}
type Files=Record<string,string|Buffer>;
const manifest=(name:string,files:Files,more:Partial<ProjectImportCreate>={}):ProjectImportCreate=>({name,files:Object.entries(files).map(([path,data])=>({path,size:Buffer.byteLength(data)})),...more});
/** Starts an import and sends every file, in parts where it is large. */
async function send(service:ProjectImportService,name:string,files:Files,more:Partial<ProjectImportCreate>={}){
 const made=await service.create(manifest(name,files,more));
 for(const [index,file] of made.files.entries()){
  const data=Buffer.from(files[file.path]!);
  for(let offset=0;offset<data.length;offset+=projectImportLimits.chunkBytes)await service.receive(made.import.id,{items:[{index,offset,data:data.subarray(offset,offset+projectImportLimits.chunkBytes).toString('base64')}]});
 }
 return made;
}
const into={projectId};
const staged=()=>readdir(options.stagingRoot),journals=()=>readdir(options.journalDir);
/** Every path below a folder, hidden ones too. */
const tree=async(path:string)=>(await readdir(path,{recursive:true})).map(String).sort();

describe('a new folder',()=>{
 it('appears whole at the commit, with plain permissions, and leaves nothing in staging',async()=>{
  const service=await open(),large=randomBytes(projectImportLimits.chunkBytes*2+17);
  const {import:{id}}=await send(service,'내 프로젝트 / 1',{'README.md':'hello','src/deep/a.bin':large,'empty.txt':''});
  expect(await readdir(options.targetRoot)).toEqual([]);
  expect(await service.status(id)).toMatchObject({state:'receiving',files:{expected:3,complete:3},result:null});
  const {result}=await service.commit(id,undefined);
  expect(result).toMatchObject({path:join(options.targetRoot,'내-프로젝트-1'),projectId:null,written:3,replaced:0,skipped:0,bytes:large.length+5});
  expect(await readFile(join(result!.path,'src/deep/a.bin'))).toEqual(large);
  expect(await readFile(join(result!.path,'empty.txt'),'utf8')).toBe('');
  expect((await stat(join(result!.path,'README.md'))).mode&0o777).toBe(0o644);
  expect(await staged()).toEqual([]);
  // A browser that lost the last answer reads the result again.
  expect((await service.status(id)).result).toEqual(result);
  expect(audits.map(item=>item.type)).toEqual(['project.import.started','project.import.committed']);
 });
 it('never joins an existing folder of the same name, whatever its case',async()=>{
  const service=await open();
  await mkdir(join(options.targetRoot,'Demo'));
  const paths=[];
  for(let n=0;n<2;n++){const {import:{id}}=await send(service,'demo',{'a.txt':'a'});paths.push((await service.commit(id,{})).result!.path.split('/').at(-1));}
  expect(paths).toEqual(['demo-2','demo-3']);
  expect(await readdir(join(options.targetRoot,'Demo'))).toEqual([]);
 });
 it('is refused when the workspace lies in a git repository, which would take the folder over',async()=>{
  const service=await open();
  await mkdir(join(world,'workspace','.git'));
  await expect(service.create(manifest('demo',{'a.txt':'a'}))).rejects.toMatchObject({code:'conflict'});
 });
 it('may not be made in or around the private folders',async()=>{
  await expect(open({targetRoot:join(world,'private','out')})).rejects.toMatchObject({code:'invalid_input'});
  await expect(open({targetRoot:world})).rejects.toMatchObject({code:'invalid_input'});
 });
});

describe('what a manifest may hold',()=>{
 it.each(['../x','a/../../x','/etc/passwd','C:/x','a\\..\\x','a//b','./a','a/.','a\0b','CON','a/nul.txt','name.','a\u202eb'])('refuses %j and writes nothing',async path=>{
  const service=await open();
  for(const more of [{},into])await expect(service.create({name:'demo',files:[{path:'ok.txt',size:1},{path,size:1}],...more})).rejects.toMatchObject({code:'unsafe_path',status:422});
  expect(await staged()).toEqual([]);expect(await tree(work)).toEqual([]);
 });
 it('refuses links, folders, clashing names and an unsafe name of the folder itself',async()=>{
  const service=await open();
  for(const kind of ['symlink','directory','other'] as const)await expect(service.create({name:'demo',files:[{path:'a',size:1,kind}]})).rejects.toMatchObject({code:'unsafe_path'});
  await expect(service.create(manifest('demo',{'A.txt':'1','a.txt':'2'}))).rejects.toMatchObject({code:'unsafe_path'});
  await expect(service.create(manifest('demo',{'a':'1','a/b':'2'}))).rejects.toMatchObject({code:'unsafe_path'});
  for(const name of ['..','.','a/b','.git','.ssh'])await expect(service.create(manifest(name,{'a.txt':'1'},into))).rejects.toMatchObject({code:'unsafe_path'});
 });
 it('keeps the limits on files, bytes, one file and imports at once',async()=>{
  const service=await open({quota:{maxFiles:2,maxTotalBytes:10,maxFileBytes:6},limits:{maxActive:2}});
  await expect(service.create(manifest('demo',{a:'1',b:'1',c:'1'}))).rejects.toMatchObject({code:'quota_exceeded',status:413});
  await expect(service.create(manifest('demo',{a:'123456',b:'12345'}))).rejects.toMatchObject({code:'quota_exceeded'});
  await expect(service.create(manifest('demo',{a:'1234567'}))).rejects.toMatchObject({code:'unsafe_path'});
  const first=await service.create(manifest('one',{a:'1'}));
  await service.create(manifest('two',{a:'1'}));
  await expect(service.create(manifest('three',{a:'1'}))).rejects.toMatchObject({code:'conflict'});
  // One that went quiet (a closed tab) makes room.
  clock+=projectImportLimits.evictMs;
  await service.create(manifest('three',{a:'1'}));
  await expect(service.status(first.import.id)).rejects.toMatchObject({code:'not_found'});
  expect(await staged()).toHaveLength(2);
 });
 it('leaves out secrets, .git and installed dependencies, and a private key under an innocent name',async()=>{
  const service=await open(),key='-----BEGIN '+'PRIVATE KEY-----\nfake\n';
  const {import:{id},files}=await send(service,'demo',{'a.txt':'a','.env':'X=1','.git/config':'x','node_modules/x/i.js':'x','notes.txt':key});
  expect(files.map(file=>file.path)).toEqual(['a.txt','notes.txt']);
  const {result}=await service.commit(id,{});
  expect(result).toMatchObject({written:1,dropped:{secret:1,vcs:1,dependency:1,'secret-content':1}});
  expect(await tree(result!.path)).toEqual(['a.txt']);
  expect(planProjectImport([{path:'node_modules/x/i.js',size:1}],{includeDependencies:true}).files).toBe(1);
 });
 it('takes parts in order only, and none past the announced size',async()=>{
  const service=await open(),{import:{id}}=await service.create({name:'demo',files:[{path:'a.txt',size:4}]}),part=(offset:number,text:string)=>service.receive(id,{items:[{index:0,offset,data:Buffer.from(text).toString('base64')}]});
  await expect(part(2,'ab')).rejects.toMatchObject({code:'offset_mismatch'});
  await expect(part(0,'abcde')).rejects.toMatchObject({code:'invalid_input'});
  await expect(part(0,'ab')).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.receive(id,{items:[{index:9,offset:0,data:'YQ=='}]})).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.receive(id,{items:[{index:0,offset:0,data:'!!'}]})).rejects.toMatchObject({code:'invalid_input'});
  await expect(service.commit(id,{})).rejects.toMatchObject({code:'incomplete'});
  await part(0,'abcd');
  await expect(part(0,'abcd')).rejects.toMatchObject({code:'offset_mismatch'});
  expect((await service.commit(id,{})).result).toMatchObject({written:1});
 });
});

describe('into an existing project',()=>{
 const old=async()=>{await mkdir(join(work,'app'));await writeFile(join(work,'app','run.sh'),'old');await chmod(join(work,'app','run.sh'),0o755);await writeFile(join(work,'app','keep.txt'),'mine');};
 it('puts the folder below the work folder at the commit, not before',async()=>{
  const service=await open(),{import:{id},conflicts}=await send(service,'app',{'a.txt':'a','sub/b.txt':'b'},into);
  expect(conflicts.count).toBe(0);expect(await tree(work)).toEqual([]);
  expect((await service.commit(id,{})).result).toMatchObject({path:join(work,'app'),projectId,written:2});
  expect(await tree(work)).toEqual(['app','app/a.txt','app/sub','app/sub/b.txt']);
  expect((await stat(join(work,'app/a.txt'))).nlink).toBe(1);
 });
 it('refuses to replace a file unless told to, says so at the start, and lets the owner decide afterwards',async()=>{
  await old();
  const service=await open(),files={'run.sh':'new!','new.txt':'n'};
  const {import:{id},conflicts}=await send(service,'app',files,into);
  expect(conflicts).toEqual({count:1,sample:['run.sh']});
  await expect(service.commit(id,undefined)).rejects.toMatchObject({code:'import_conflict',status:409,details:{count:1}});
  expect(await tree(work)).toEqual(['app','app/keep.txt','app/run.sh']);
  expect((await service.commit(id,{onConflict:'skip'})).result).toMatchObject({written:1,replaced:0,skipped:1});
  expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('old');expect(await readFile(join(work,'app/new.txt'),'utf8')).toBe('n');
  const again=await send(service,'app',files,into);
  expect((await service.commit(again.import.id,{onConflict:'overwrite'})).result).toMatchObject({written:2,replaced:2,skipped:0});
  expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('new!');
  // A replaced script stays a script; what was not sent stays as it was.
  expect((await stat(join(work,'app/run.sh'))).mode&0o777).toBe(0o755);
  expect(await readFile(join(work,'app/keep.txt'),'utf8')).toBe('mine');
  expect(await tree(work)).toEqual(['app','app/keep.txt','app/new.txt','app/run.sh']);
  expect(await staged()).toEqual([]);
 });
 it('never follows a link out of the project, at the start or put there later',async()=>{
  const outside=join(world,'outside'),service=await open();
  await mkdir(outside);await writeFile(join(outside,'a.txt'),'theirs');
  const later=await send(service,'app',{'sub/a.txt':'x'},into);
  await symlink(outside,join(work,'linked'));await mkdir(join(work,'app'));await symlink(outside,join(work,'app','sub'));await symlink(join(outside,'a.txt'),join(work,'app','file.txt'));
  await expect(service.create(manifest('linked',{'a.txt':'x'},into))).rejects.toMatchObject({code:'unsafe_path'});
  await expect(service.create(manifest('app',{'file.txt':'x'},into))).rejects.toMatchObject({code:'unsafe_path'});
  for(const onConflict of ['refuse','skip','overwrite'])await expect(service.commit(later.import.id,{onConflict})).rejects.toMatchObject({code:'unsafe_path'});
  expect(await readdir(outside)).toEqual(['a.txt']);expect(await readFile(join(outside,'a.txt'),'utf8')).toBe('theirs');
 });
 it('refuses a file where a folder must go, and the reverse',async()=>{
  const service=await open();
  await writeFile(join(work,'app'),'file');await mkdir(join(work,'lib'));await mkdir(join(work,'lib','a.txt'));
  await expect(service.create(manifest('app',{'a.txt':'x'},into))).rejects.toMatchObject({code:'unsafe_path'});
  await expect(service.create(manifest('lib',{'a.txt':'x'},into))).rejects.toMatchObject({code:'unsafe_path'});
 });
 it('refuses staged files that were swapped for links or had a second name',async()=>{
  const service=await open(),{import:{id}}=await send(service,'app',{'a.txt':'a','b.txt':'b'},into),files=join(options.stagingRoot,id,'files');
  await rm(join(files,'a.txt'));await symlink('/etc/hosts',join(files,'a.txt'));
  await expect(service.commit(id,{})).rejects.toMatchObject({code:'unsafe_path'});
  await rm(join(files,'a.txt'));await link(join(files,'b.txt'),join(files,'a.txt'));
  await expect(service.commit(id,{})).rejects.toMatchObject({code:'unsafe_path'});
  expect(await tree(work)).toEqual([]);
 });
 it('refuses unknown and archived projects, a missing work folder and AgentOS private folders',async()=>{
  const folder=(workDir:string,archived=false)=>open({project:async()=>({workDir,archived})}),start=async(service:ProjectImportService)=>service.create(manifest('app',{a:'1'},into));
  await expect(start(await open({project:async()=>null}))).rejects.toMatchObject({status:404});
  await expect(start(await folder(work,true))).rejects.toMatchObject({code:'conflict'});
  await expect(start(await folder(join(world,'gone')))).rejects.toMatchObject({code:'conflict'});
  await symlink(join(world,'private'),join(world,'alias'));
  for(const path of [join(world,'private'),join(world,'alias'),world])await expect(start(await folder(path))).rejects.toMatchObject({code:'forbidden'});
 });
 it.runIf(process.platform==='darwin')('works the same in a project on another volume, and takes back there too',async()=>{
  const image=join(world,'disk.dmg'),mount=join(world,'volume');
  await mkdir(mount);
  execFileSync('hdiutil',['create','-size','20m','-fs','APFS','-volname','tarsus-import','-quiet',image]);
  execFileSync('hdiutil',['attach',image,'-mountpoint',mount,'-nobrowse','-quiet']);
  try{
   work=join(mount,'work');await mkdir(work);await old();
   const {link:real}=await import('node:fs/promises');
   let calls=0;
   const service=await open({linkFile:async(from,to)=>{if(++calls===2)throw Object.assign(new Error('full'),{code:'ENOSPC'});await real(from,to);}});
   const {import:{id}}=await send(service,'app',{'run.sh':'new!','sub/new.txt':'n'},into);
   await expect(service.commit(id,{onConflict:'overwrite'})).rejects.toMatchObject({status:507});
   expect(await tree(work)).toEqual(['app','app/keep.txt','app/run.sh']);expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('old');
   expect((await service.commit(id,{onConflict:'overwrite'})).result).toMatchObject({written:2,replaced:1});
   expect(await tree(work)).toEqual(['app','app/keep.txt','app/run.sh','app/sub','app/sub/new.txt']);
   expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('new!');expect(await staged()).toEqual([]);
  }finally{execFileSync('hdiutil',['detach',mount,'-force','-quiet']);}
 },60_000);
 it('takes everything back when one file fails, and the same upload can be finished afterwards',async()=>{
  await old();
  let calls=0;
  const {link:real}=await import('node:fs/promises');
  const service=await open({linkFile:async(from,to)=>{if(++calls===3)throw Object.assign(new Error('full'),{code:'ENOSPC'});await real(from,to);}});
  const {import:{id}}=await send(service,'app',{'run.sh':'new!','x/new.txt':'n','x/two.txt':'2'},into),before=await tree(work);
  await expect(service.commit(id,{onConflict:'overwrite'})).rejects.toMatchObject({status:507});
  expect(await tree(work)).toEqual(before);
  expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('old');expect((await stat(join(work,'app/run.sh'))).nlink).toBe(1);
  expect(await journals()).toEqual([]);
  expect((await service.commit(id,{onConflict:'overwrite'})).result).toMatchObject({written:3,replaced:1});
  expect(await readFile(join(work,'app/run.sh'),'utf8')).toBe('new!');
 });
});

describe('cancel, a full disk and a restart',()=>{
 it('cancel removes what was sent and nothing else',async()=>{
  const service=await open(),{import:{id}}=await send(service,'app',{'a.txt':'a'},into);
  expect(await staged()).toEqual([id]);
  expect(await service.cancel(id)).toEqual({cancelled:true});
  expect(await staged()).toEqual([]);expect(await tree(work)).toEqual([]);
  for(const step of [()=>service.cancel(id),()=>service.commit(id,{}),()=>service.progress(id),()=>service.status(id)])await expect(step()).rejects.toMatchObject({status:404});
  expect(audits.at(-1)).toMatchObject({type:'project.import.discarded',payload:{reason:'cancelled'}});
 });
 it('removes an upload nothing was sent to for a while',async()=>{
  const service=await open(),{import:{id}}=await send(service,'app',{'a.txt':'a'},into);
  clock+=projectImportLimits.idleMs-1;expect(await service.sweepIdle()).toBe(0);
  clock+=1;expect(await service.sweepIdle()).toBe(1);
  expect(await staged()).toEqual([]);await expect(service.status(id)).rejects.toMatchObject({status:404});
 });
 it('takes back half a part when the disk is full, and goes on from there',async()=>{
  let full=true;
  const service=await open({writePart:async(handle,data)=>{if(full){await handle.write(data.subarray(0,1));throw Object.assign(new Error('full'),{code:'ENOSPC'});}await handle.writeFile(data);}});
  const {import:{id}}=await service.create({name:'demo',files:[{path:'a.txt',size:3}]}),part={items:[{index:0,offset:0,data:Buffer.from('abc').toString('base64')}]};
  await expect(service.receive(id,part)).rejects.toMatchObject({status:507});
  expect((await service.progress(id)).files[0]).toMatchObject({received:0});
  full=false;await service.receive(id,part);
  expect(await readFile(join((await service.commit(id,{})).result!.path,'a.txt'),'utf8')).toBe('abc');
  await expect((await open({freeBytes:async()=>projectImportLimits.reserveFreeBytes})).create(manifest('demo',{a:'1'}))).rejects.toMatchObject({status:507});
 });
 it('a restart during the upload clears its staging, leaves the project alone and keeps what is not its own',async()=>{
  const first=await open(),{import:{id}}=await send(first,'app',{'a.txt':'a'},into);
  await mkdir(join(options.stagingRoot,'not-ours'));
  const second=await open();
  expect(await staged()).toEqual(['not-ours']);expect(await tree(work)).toEqual([]);
  expect(errors.map(String).join()).toContain('not-ours');
  await expect(second.status(id)).rejects.toMatchObject({status:404});
 });
 it('leaves the staging of another Control that still runs (an update in progress)',async()=>{
  const first=await open(),{import:{id}}=await send(first,'app',{'a.txt':'a'},into),marker=join(options.stagingRoot,id,'agentos-import-staging.json');
  // The parent process stands for the other Control.
  await writeFile(marker,JSON.stringify({...JSON.parse(await readFile(marker,'utf8')),pid:process.ppid}));
  await open();expect(await staged()).toEqual([id]);
  clock+=projectImportLimits.maxAgeMs;
  await open();expect(await staged()).toEqual([]);
 });
 it('a restart in the middle of a commit puts the project back as it was',async()=>{
  await mkdir(join(work,'app'));await writeFile(join(work,'app','a.txt'),'old a');await writeFile(join(work,'app','b.txt'),'old b');
  const before=await tree(work),{link:real}=await import('node:fs/promises');
  let calls=0,reached=()=>{};
  const stuck=new Promise<void>(done=>{reached=done;});
  const first=new ProjectImportService({...options,linkFile:async(from,to)=>{
   // Control dies here: after a replaced file and a new one, with the next replacement half done.
   if(++calls===3){await real(from,to);reached();await new Promise(()=>{});}
   await real(from,to);
  }});
  await first.start();
  const {import:{id}}=await send(first,'app',{'a.txt':'new a','new/c.txt':'c','b.txt':'new b'},into);
  void first.commit(id,{onConflict:'overwrite'}).catch(()=>undefined);
  await stuck;
  expect(await readFile(join(work,'app/a.txt'),'utf8')).toBe('new a');expect(existsSync(join(work,'app/new/c.txt'))).toBe(true);
  const second=await open();
  expect(await tree(work)).toEqual(before);
  expect(await readFile(join(work,'app/a.txt'),'utf8')).toBe('old a');expect(await readFile(join(work,'app/b.txt'),'utf8')).toBe('old b');
  expect(await staged()).toEqual([]);expect(await journals()).toEqual([]);expect(errors).toEqual([]);
  await expect(second.status(id)).rejects.toMatchObject({status:404});
 });
 it('a restart between reserving and moving a new folder removes the empty one; a folder that arrived is kept',async()=>{
  const service=await open(),{import:{id}}=await send(service,'demo',{'a.txt':'a'}),{result}=await service.commit(id,{});
  const file=join(options.journalDir,id+'.json'),journal=JSON.parse(await readFile(file,'utf8'));
  await writeFile(file,JSON.stringify({...journal,state:'moving'}));
  expect(await (await open()).status(id)).toMatchObject({state:'committed',result});
  await writeFile(file,JSON.stringify({...journal,state:'moving'}));await rm(join(result!.path,'a.txt'));
  const third=await open();
  expect(await readdir(options.targetRoot)).toEqual([]);await expect(third.status(id)).rejects.toMatchObject({status:404});
 });
 it('forgets the record of a finished import after a day',async()=>{
  const service=await open(),{import:{id}}=await send(service,'demo',{'a.txt':'a'});
  await service.commit(id,{});
  clock+=projectImportLimits.keepRecordMs;
  await open();expect(await journals()).toEqual([]);expect(await readdir(options.targetRoot)).toEqual(['demo']);
 });
});
