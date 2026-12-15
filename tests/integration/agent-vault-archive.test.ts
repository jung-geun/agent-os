import {lstat,mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {crc32,deflateRawSync,gunzipSync,gzipSync} from 'node:zlib';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentVaultArchiveLimits,type AgentVaultUploadJob,type AgentVaultUploadPlan} from '@agent-os/contracts/agent-vault';
import {AgentVaultService,registerAgentVaultRoutes,type VaultBackend} from '../../apps/control/src/agent-vault-service.ts';
import {archiveEntryPath,listArchive,walkArchive} from '../../apps/control/src/agent-vault-archive.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {archivePieces,effectiveChoice,gzipTar,tarEntryHeader,type PackFile} from '../../apps/web/src/agent-vault-upload.tsx';

/*
 * 외부 Vault 가져오기 as one archive: the browser packs the folder into a tar.gz (the same packing function runs here in Node, with
 * Node's CompressionStream), sends it in pieces under the 1 MB proxy limit, and Control unpacks it with its own tar/ZIP reader and
 * the folder upload's per-file rules. Then the conflict-only plan and the background apply with progress. A stand-in vault backend
 * answers the skill's tools (no skill bundle needed); files live in temporary directories.
 */
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const fakeAuth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();
const text=(value:string)=>Buffer.from(value,'utf8');

// ---------------------------------------------------------------- archive builders for the tests
interface TarItem {name:string;data?:Buffer;type?:string;link?:string}
function tarHeader(name:string,size:number,type:string,link=''):Buffer{
 const block=Buffer.alloc(512);
 block.write(name,0,100,'utf8');block.write('0000644\0',100,'latin1');block.write('0000000\0',108,'latin1');block.write('0000000\0',116,'latin1');
 block.write(size.toString(8).padStart(11,'0')+'\0',124,'latin1');block.write('14712345670\0',136,'latin1');
 block.write('        ',148,'latin1');block.write(type,156,'latin1');block.write(link,157,100,'utf8');block.write('ustar\0',257,'latin1');block.write('00',263,'latin1');
 let sum=0;for(const byte of block)sum+=byte;
 block.write(sum.toString(8).padStart(6,'0')+'\0 ',148,'latin1');
 return block;
}
function tar(items:TarItem[]):Buffer{
 const parts:Buffer[]=[];
 for(const item of items){
  const data=item.data??Buffer.alloc(0),type=item.type??'0';
  parts.push(tarHeader(item.name,type==='0'?data.length:0,type,item.link));
  if(type==='0'&&data.length){parts.push(data);parts.push(Buffer.alloc((512-data.length%512)%512));}
 }
 parts.push(Buffer.alloc(1024));
 return Buffer.concat(parts);
}
interface ZipItem {name:string;data?:Buffer;method?:number;symlink?:boolean;declared?:number}
function zip(items:ZipItem[]):Buffer{
 const locals:Buffer[]=[],central:Buffer[]=[];let offset=0;
 for(const item of items){
  const data=item.data??Buffer.alloc(0),method=item.method??8,name=Buffer.from(item.name,'utf8');
  const packed=method===8?deflateRawSync(data):data,crc=crc32(data)>>>0,size=item.declared??data.length;
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);local.writeUInt16LE(0x0800,6);local.writeUInt16LE(method,8);
  local.writeUInt32LE(crc,14);local.writeUInt32LE(packed.length,18);local.writeUInt32LE(size,22);local.writeUInt16LE(name.length,26);
  const record=Buffer.alloc(46);record.writeUInt32LE(0x02014b50,0);record.writeUInt16LE(item.symlink?0x0314:0x0314,4);record.writeUInt16LE(20,6);record.writeUInt16LE(0x0800,8);record.writeUInt16LE(method,10);
  record.writeUInt32LE(crc,16);record.writeUInt32LE(packed.length,20);record.writeUInt32LE(size,24);record.writeUInt16LE(name.length,28);
  record.writeUInt32LE(((item.symlink?0o120777:0o100644)<<16)>>>0,38);record.writeUInt32LE(offset,42);
  locals.push(local,name,packed);central.push(record,name);offset+=30+name.length+packed.length;
 }
 const directory=Buffer.concat(central),end=Buffer.alloc(22);
 end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(items.length,8);end.writeUInt16LE(items.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...locals,directory,end]);
}
/** Notes of ordinary Markdown text (compressible like real notes, not like repeated bytes). */
function noteText(index:number,size:number){
 let seed=index*2654435761%4294967296;const random=()=>(seed=(seed*1664525+1013904223)%4294967296)/4294967296;
 const words=['배포','vault','에이전트','기록','테스트','결정','memory','프로젝트','링크','문서','검토','빌드','서버','설정','오류','수정','canary','rollback','index','graph'];
 let out='---\ntitle: 노트 '+index+'\nupdated: 2026-11-'+String(1+index%28).padStart(2,'0')+'\n---\n# 노트 '+index+'\n\n';
 while(Buffer.byteLength(out)<size){out+=Array.from({length:12},()=>words[Math.floor(random()*words.length)]).join(' ')+' '+Math.floor(random()*100000)+'.\n';if(random()<0.1)out+='\n## 단락 '+Math.floor(random()*50)+'\n\n';}
 return out;
}

// ---------------------------------------------------------------- a stand-in Agent Vault
interface FakeDoc {content:string;sha256:string;updated:string|null}
function fakeVault(vaultPath?:string){
 const docs=new Map<string,FakeDoc>(),calls:{name:string;args:Record<string,unknown>}[]=[];
 let writeDelayMs=0;
 const tool=async(name:string,args:Record<string,unknown>={}):Promise<Record<string,unknown>>=>{
  calls.push({name,args});
  if(name==='project_list')return {projects:[{id:'agentos-agent'},{id:'demo'}]};
  if(name==='doc_read'){const doc=docs.get(String(args.path));if(!doc)throw new AppError('not_found','missing',404);return {content:doc.content,sha256:doc.sha256,truncated:false,frontmatter:doc.updated?{updated:doc.updated}:{}};}
  if(name==='history')return {records:[],hasMore:false};
  if(name==='doc_write'){if(writeDelayMs)await new Promise(resolve=>setTimeout(resolve,writeDelayMs));return {path:args.path};}
  if(name==='remember'||name==='log_write'){if(writeDelayMs)await new Promise(resolve=>setTimeout(resolve,writeDelayMs));return {ref:'memory:'+calls.length,created:true};}
  if(name==='tidy')return {links:{totals:{total:3,broken:0},orphans:{total:1}}};
  return {};
 };
 const backend={tool,read:async()=>{throw new Error('unused');},search:async()=>[],status:()=>({state:'ready',detail:''}),bundle:'/nonexistent-bundle',vaultPath,version:'test'} as unknown as VaultBackend;
 return {backend,docs,calls,slow:(ms:number)=>{writeDelayMs=ms;}};
}

describe('archive reader (Control)',()=>{
 let dir:string;
 beforeAll(async()=>{dir=await mkdtemp(join(tmpdir(),'aos-archive-unit-'));});
 afterAll(async()=>{if(dir)await rm(dir,{recursive:true,force:true});});
 const file=async(name:string,data:Buffer)=>{const path=join(dir,name);await writeFile(path,data);return path;};

 it('normalises entry names and refuses absolute, .., drive and NUL names',()=>{
  expect(archiveEntryPath('./projects//demo/./a.md')).toBe('projects/demo/a.md');
  expect(archiveEntryPath('vault/')).toBe('vault');
  expect(archiveEntryPath('a\\b.md',{backslashes:true})).toBe('a/b.md');
  for(const bad of ['/etc/passwd','../x.md','a/../../x.md','C:/x.md','a\0b.md'])expect(()=>archiveEntryPath(bad),bad).toThrow(AppError);
  expect(()=>archiveEntryPath('..\\..\\x.md',{backslashes:true})).toThrow(/폴더 밖/);
 });

 it('reads what the browser packs (ustar + pax for long and Korean names) back byte for byte',async()=>{
  const files=[{path:'projects/demo/wiki/a.md',data:text('# A\n')},{path:'projects/한글-프로젝트/wiki/'+'아주-긴-이름-'.repeat(12)+'.md',data:text(noteText(1,4000))},{path:'empty.md',data:Buffer.alloc(0)},{path:'.agent-vault/memory.db',data:Buffer.alloc(3000,7)}];
  const pack:PackFile[]=files.map(item=>({path:item.path,size:item.data.length,lastModified:1_765_000_000_000,read:async()=>new Uint8Array(item.data)}));
  const chunks:Buffer[]=[];
  for await(const piece of archivePieces(gzipTar(pack),1000))chunks.push(Buffer.from(piece));
  expect(chunks.slice(0,-1).every(chunk=>chunk.length===1000)).toBe(true);
  const archive=await file('browser.tar.gz',Buffer.concat(chunks));
  const read=new Map<string,Buffer>();
  await walkArchive(archive,'tar.gz',{want:()=>true,visit:(entry,data)=>{if(data)read.set(entry.name,data);}});
  expect([...read.keys()]).toEqual(files.map(item=>item.path));
  for(const item of files)expect(read.get(item.path)!.equals(item.data),item.path).toBe(true);
  expect(tarEntryHeader('a.md',1,0).length).toBe(512);
  expect(tarEntryHeader('노트.md',1,0).length).toBe(1536);// pax header + record + ustar header
 });

 it('refuses corrupt, oversized-by-count, bombed and lying archives with Korean messages',async()=>{
  const corrupt=Buffer.from(tar([{name:'a.md',data:text('x')}]));corrupt[10]=0x41;// header checksum no longer matches
  await expect(listArchive(await file('corrupt.tar',corrupt),'tar')).rejects.toThrow(/검사합/);
  const many=await file('many.tar',tar(Array.from({length:11},(_,index)=>({name:'n'+index+'.md',data:text('x')}))));
  await expect(listArchive(many,'tar',{...agentVaultArchiveLimits,entries:10})).rejects.toThrow(/항목이 10개를 넘습니다/);
  // 64 MB of zeros in a ~64 KB tar.gz: past 32 MB unpacked the ratio guard stops reading.
  const bomb=await file('bomb.tar.gz',gzipSync(tar([{name:'.agent-vault/memory.db',data:Buffer.alloc(64*1024*1024)}])));
  await expect(walkArchive(bomb,'tar.gz',{want:()=>true,visit:()=>undefined})).rejects.toThrow(/압축 폭탄/);
  const zipBomb=await file('bomb.zip',zip([{name:'.agent-vault/memory.db',data:Buffer.alloc(40*1024*1024)}]));
  await expect(walkArchive(zipBomb,'zip',{want:()=>true,visit:()=>undefined})).rejects.toThrow(/압축 폭탄/);
  // An entry that inflates to more than its declared size is never inflated past it.
  const liar=await file('liar.zip',zip([{name:'a.md',data:Buffer.alloc(1_000_000,97),declared:100}]));
  await expect(walkArchive(liar,'zip',{want:()=>true,visit:()=>undefined})).rejects.toThrow(/적힌 크기보다/);
  await expect(listArchive(await file('notgz.tar.gz',text('plain text, not gzip at all')),'tar.gz')).rejects.toThrow(/gzip|tar/);
 });
});

describe('archive upload through the real routes',()=>{
 let dir:string,app:FastifyInstance,staging:string,vault:ReturnType<typeof fakeVault>;
 let requests=0;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-archive-routes-'));staging=join(dir,'private','tmp','agent-vault-uploads');
  vault=fakeVault(join(dir,'vault'));
  const service=new AgentVaultService(vault.backend,{uploads:{stagingDir:staging,backupDir:join(dir,'backups')}});
  app=Fastify();
  app.addHook('onRequest',async()=>{requests++;});
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:(error as {statusCode?:number}).statusCode??500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:String(error)}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
 });
 afterAll(async()=>{await app?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 const call=async(method:'GET'|'POST'|'DELETE',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };
 /** Starts an archive session, sends the bytes in ≤640 KiB pieces and unpacks them. */
 const sendArchive=async(data:Buffer|AsyncIterable<Uint8Array>,format:'tar.gz'|'tar'|'zip',name?:string)=>{
  const started=await call('POST','/api/agent-vault/uploads/archive',{format,...name?{name}:{},...Buffer.isBuffer(data)?{bytes:data.length}:{}});
  expect(started.status,JSON.stringify(started.body)).toBe(200);
  const id=started.body.id as string;
  let offset=0,pieces=0,largestBody=0;
  const iterable=Buffer.isBuffer(data)?archivePieces(new Blob([new Uint8Array(data)]).stream()):data;
  for await(const piece of iterable){
   const body={offset,data:Buffer.from(piece).toString('base64')};
   largestBody=Math.max(largestBody,Buffer.byteLength(JSON.stringify(body)));
   const sent=await call('POST','/api/agent-vault/uploads/'+id+'/archive',body);
   expect(sent.status,JSON.stringify(sent.body)).toBe(200);
   offset+=piece.length;pieces++;
  }
  const extracted=await call('POST','/api/agent-vault/uploads/'+id+'/extract',{bytes:offset});
  return {id,extracted,pieces,bytes:offset,largestBody};
 };
 const waitJob=async(id:string,seen?:(job:AgentVaultUploadJob)=>void)=>{
  for(let attempt=0;attempt<3000;attempt++){
   const job=(await call('GET','/api/agent-vault/uploads/'+id+'/job')).body as AgentVaultUploadJob;
   seen?.(job);
   if(job.state!=='running')return job;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  throw new Error('job did not finish');
 };

 it('unpacks a tar.gz with the folder rules: links, devices, hidden, binary and big files left out; one top folder dropped',async()=>{
  const archive=gzipSync(tar([
   {name:'my-vault/',type:'5'},
   {name:'my-vault/projects/demo/wiki/a.md',data:text('# A\n\nbody a\n')},
   {name:'my-vault/projects/demo/wiki/b.md',data:text('# B\n\nbody b\n')},
   {name:'my-vault/_meta/settings.json',data:text('{}')},
   {name:'my-vault/.obsidian/app.md',data:text('# hidden\n')},
   {name:'my-vault/image.png',data:Buffer.alloc(10,1)},
   {name:'my-vault/projects/demo/wiki/huge.md',data:Buffer.alloc(agentVaultArchiveLimits.pieceBytes*9,97)},
   {name:'my-vault/projects/demo/wiki/link.md',type:'2',link:'/etc/passwd'},
   {name:'my-vault/projects/demo/wiki/hard.md',type:'1',link:'my-vault/projects/demo/wiki/a.md'},
   {name:'my-vault/dev-null',type:'3'},
   {name:'my-vault/.agent-vault/memory.db-shm',data:Buffer.alloc(10)},
  ]));
  const {id,extracted}=await sendArchive(archive,'tar.gz');
  expect(extracted.status,JSON.stringify(extracted.body)).toBe(200);
  const scan=extracted.body;
  expect(scan.root).toBe('my-vault');expect(scan.uploaded).toBe(3);
  const reasons=Object.fromEntries((scan.skipped as {reason:string;count:number}[]).map(item=>[item.reason,item.count]));
  expect(reasons).toMatchObject({'심볼릭 링크(따라가지 않음)':1,'하드 링크(풀지 않음)':1,'장치·특수 파일(풀지 않음)':1,'숨김 파일·폴더':1,'Markdown·JSON이 아닌 파일':1,'5MB를 넘는 파일':1,'SQLite 보조 파일(-wal·-shm·-journal)':1});
  expect(await readFile(join(staging,id,'files','projects/demo/wiki/a.md'),'utf8')).toBe('# A\n\nbody a\n');
  // Nothing but regular files were created, and the archive itself is gone.
  expect((await lstat(join(staging,id,'files','projects/demo/wiki/link.md')).catch(()=>null))).toBeNull();
  expect(await readdir(join(staging,id))).not.toContain('archive.bin');
  // File routes do not mix with an archive session; extracting twice is refused.
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/batch',{items:[{path:'x.md',offset:0,total:1,data:'eA=='}]})).status).toBe(409);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/extract',{bytes:archive.length})).status).toBe(409);
  const planned=await call('POST','/api/agent-vault/uploads/'+id+'/plan',{});
  expect(planned.status,JSON.stringify(planned.body).slice(0,400)).toBe(200);
  expect(planned.body.counts.create).toBe(2);
  await call('DELETE','/api/agent-vault/uploads/'+id);
 });

 it('refuses traversal, absolute names and NUL in names, and removes the session',async()=>{
  for(const name of ['../escape.md','projects/../../escape.md','/etc/escape.md']){
   const {id,extracted}=await sendArchive(gzipSync(tar([{name:'projects/demo/wiki/ok.md',data:text('# ok\n')},{name,data:text('# evil\n')}])),'tar.gz');
   expect(extracted.status,name).toBe(422);expect(extracted.body.error.message).toMatch(/폴더 밖|절대 경로/);
   expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(404);
   expect(await readdir(staging)).not.toContain(id);
  }
  const nul=await sendArchive(zip([{name:'a\0b.md',data:text('x')}]),'zip');
  expect(nul.extracted.status).toBe(422);expect(nul.extracted.body.error.message).toMatch(/NUL/);
  await expect(lstat(join(dir,'private','tmp','escape.md'))).rejects.toThrow();
 });

 it('unpacks a ZIP (stored + deflate), skips symlinks and unneeded entries, refuses other methods for files it needs',async()=>{
  const good=await sendArchive(zip([
   {name:'projects/demo/wiki/z1.md',data:text('# Z1\n\nzip one\n'),method:0},
   {name:'projects/demo/wiki/z2.md',data:text(noteText(2,5000))},
   {name:'projects\\demo\\wiki\\win.md',data:text('# windows separators\n')},
   {name:'projects/demo/wiki/link.md',data:text('/etc/passwd'),method:0,symlink:true},
   {name:'__MACOSX/projects/._z1.md',data:Buffer.alloc(20)},
   {name:'assets/photo.png',data:Buffer.alloc(30,3),method:12},
  ]),'zip','zipped');
  expect(good.extracted.status,JSON.stringify(good.extracted.body)).toBe(200);
  expect(good.extracted.body.uploaded).toBe(3);
  const reasons=Object.fromEntries((good.extracted.body.skipped as {reason:string;count:number}[]).map(item=>[item.reason,item.count]));
  expect(reasons).toMatchObject({'심볼릭 링크(따라가지 않음)':1,'macOS 압축 부산물(__MACOSX)':1,'Markdown·JSON이 아닌 파일':1});
  expect(await readFile(join(staging,good.id,'files','projects/demo/wiki/win.md'),'utf8')).toBe('# windows separators\n');
  await call('DELETE','/api/agent-vault/uploads/'+good.id);
  const bzip=await sendArchive(zip([{name:'projects/demo/wiki/b.md',data:text('# b\n'),method:12}]),'zip');
  expect(bzip.extracted.status).toBe(422);expect(bzip.extracted.body.error.message).toMatch(/압축 방식 12.*지원하지 않습니다/);
  const notAnArchive=await sendArchive(text('just some text'),'zip');
  expect(notAnArchive.extracted.status).toBe(422);expect(notAnArchive.extracted.body.error.message).toMatch(/형식을 알아보지 못했습니다/);
 });

 it('refuses more than 20,000 files and checks piece order, size and the finished length',async()=>{
  const many=gzipSync(tar(Array.from({length:20_001},(_,index)=>({name:'projects/demo/wiki/n'+index+'.md',data:text('# n'+index+'\n')}))));
  const refused=await sendArchive(many,'tar.gz');
  expect(refused.extracted.status).toBe(422);expect(refused.extracted.body.error.message).toMatch(/20,000개를 넘습니다/);
  const started=(await call('POST','/api/agent-vault/uploads/archive',{format:'tar.gz',bytes:10})).body.id as string;
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/archive',{offset:4,data:'AAAA'})).status).toBe(409);
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/archive',{offset:0,data:Buffer.alloc(11).toString('base64')})).status).toBe(422);
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/archive',{offset:0,data:Buffer.alloc(5).toString('base64')})).status).toBe(200);
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/extract',{bytes:10})).status).toBe(409);// not all bytes yet
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/plan',{})).status).toBe(409);// not unpacked yet
  expect((await call('POST','/api/agent-vault/uploads/'+started+'/archive',{offset:5,data:Buffer.alloc(1).toString('base64')},true)).status).toBe(403);
  const oversized=await app.inject({method:'POST',url:'/api/agent-vault/uploads/'+started+'/archive',headers:{'content-type':'application/json'},payload:JSON.stringify({offset:5,data:'A'.repeat(1024*1024)})});
  expect(oversized.statusCode).toBe(413);
  await call('DELETE','/api/agent-vault/uploads/'+started);
 },120_000);

 it('imports a 12,330-file / ~40 MB vault packed in the browser as one tar.gz in a few dozen requests, plan and apply included',async()=>{
  const count=12_330,files:PackFile[]=[];let total=0;
  for(let index=0;index<count;index++){
   const size=1200+(index*7919)%4300,path=index%10===0?'projects/p'+index%67+'/logs/2026-11-'+String(1+index%28).padStart(2,'0')+'-log-'+index+'.md':'projects/p'+index%67+'/wiki/topic-'+index%300+'/노트-'+index+'.md';
   const data=text(noteText(index,size));total+=data.length;
   files.push({path,size:data.length,lastModified:1_765_000_000_000,read:async()=>new Uint8Array(data)});
  }
  expect(total).toBeGreaterThan(38*1024*1024);
  requests=0;
  const started=Date.now();
  const sent=await sendArchive(archivePieces(gzipTar(files)),'tar.gz','owner-vault');
  expect(sent.extracted.status,JSON.stringify(sent.extracted.body).slice(0,300)).toBe(200);
  expect(sent.extracted.body.uploaded).toBe(count);
  expect(sent.largestBody).toBeLessThan(1000*1000);// every request body under the 1 MB proxy limit
  const uploadRequests=requests,uploadMs=Date.now()-started;
  const planned=await call('POST','/api/agent-vault/uploads/'+sent.id+'/plan',{});
  expect(planned.status).toBe(200);
  const plan=planned.body as AgentVaultUploadPlan;
  expect(plan.counts.create).toBe(count);expect(plan.conflictsTotal).toBe(0);
  expect(plan.newProjects.length).toBe(67);
  expect(plan.warnings.join(' ')).not.toMatch(/p1, p10/);// a count, not 67 names
  const job=await call('POST','/api/agent-vault/uploads/'+sent.id+'/job',{planId:plan.planId,conflict:'keep-both'});
  expect(job.status,JSON.stringify(job.body)).toBe(200);
  let polls=0;
  const finished=await waitJob(sent.id,()=>{polls++;});
  expect(finished.state,JSON.stringify(finished.error)).toBe('done');
  expect(finished.result!.counts.created).toBe(count);
  const all=requests;
  console.warn('agent-vault-archive: '+count+' files / '+(total/1024/1024).toFixed(1)+' MB -> tar.gz '+(sent.bytes/1024/1024).toFixed(1)+' MB in '+sent.pieces+' pieces; upload+extract '+uploadRequests+' requests ('+uploadMs+' ms); with plan, apply and '+polls+' status polls: '+all+' requests');
  expect(uploadRequests).toBe(sent.pieces+2);
  expect(uploadRequests).toBeLessThan(40);
 },600_000);
});

describe('conflict-only plan and the background apply',()=>{
 let dir:string,app:FastifyInstance,vault:ReturnType<typeof fakeVault>,vaultPath:string;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-archive-conflicts-'));vaultPath=join(dir,'vault');
  vault=fakeVault(vaultPath);
  const service=new AgentVaultService(vault.backend,{uploads:{stagingDir:join(dir,'staging'),backupDir:join(dir,'backups')}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message,details:error.details}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:(error as {statusCode?:number}).statusCode??500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:String(error)}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
  // What the vault already holds: two notes with other content, one with the same, a user note, and a taken keep-both name.
  const put=async(path:string,content:string,updated:string|null=null)=>{vault.docs.set(path,{content,sha256:'f'.repeat(64),updated});await mkdir(join(vaultPath,path,'..'),{recursive:true});await writeFile(join(vaultPath,path),content);};
  await put('projects/demo/wiki/a.md','# A\n\nold a\n','2026-01-01');
  await put('projects/demo/wiki/b.md','# B\n\nold b\n','2026-01-01');
  await put('projects/demo/wiki/same.md','# Same\n\nsame body\n');
  await put('user/profile.md','# Profile\n\nold\n');
  await put('projects/demo/wiki/c.md','# C\n\nold c\n');
  await mkdir(join(vaultPath,'.agent-vault'),{recursive:true});
  const db=new DatabaseSync(join(vaultPath,'.agent-vault','memory.db'));db.exec('CREATE TABLE t(x)');db.close();
 });
 afterAll(async()=>{await app?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 const call=async(method:'GET'|'POST'|'DELETE',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };
 const upload=async(entries:{path:string;data:Buffer}[])=>{
  const archive=gzipSync(tar(entries.map(entry=>({name:entry.path,data:entry.data}))));
  const id=(await call('POST','/api/agent-vault/uploads/archive',{format:'tar.gz',bytes:archive.length})).body.id as string;
  for(let offset=0;offset<archive.length;offset+=agentVaultArchiveLimits.pieceBytes)expect((await call('POST','/api/agent-vault/uploads/'+id+'/archive',{offset,data:archive.subarray(offset,offset+agentVaultArchiveLimits.pieceBytes).toString('base64')})).status).toBe(200);
  const extracted=await call('POST','/api/agent-vault/uploads/'+id+'/extract',{bytes:archive.length});
  expect(extracted.status,JSON.stringify(extracted.body)).toBe(200);
  return id;
 };
 const memoryDb=async()=>{
  const file=join(dir,'source.db');await rm(file,{force:true});
  const db=new DatabaseSync(file);
  db.exec("CREATE TABLE memories(id INTEGER PRIMARY KEY,scope TEXT,project TEXT,title TEXT,content TEXT,tags TEXT,status TEXT,kind TEXT,source_path TEXT)");
  const add=db.prepare('INSERT INTO memories(scope,project,title,content,tags,status,kind,source_path) VALUES(?,?,?,?,?,?,?,?)');
  add.run('project','demo','2026-11-02-deploy.md','배포 기록 본문','[]','active','log','projects/demo/logs/2026-11-02-deploy.md');
  add.run('project','demo','worktree 기록','작업 트리 기록 본문','[]','active','worktree',null);
  add.run('project','demo','old','대체된 기록','[]','superseded','knowledge',null);
  add.run('project','demo','기억','새 기억 본문','[]','active','knowledge',null);
  db.close();
  return readFile(file);
 };

 it('lists only real conflicts with their possible choices; the plan id does not depend on the choice',async()=>{
  const id=await upload([
   {path:'projects/demo/wiki/a.md',data:text('---\nupdated: 2026-12-01\n---\n# A\n\nnew a\n')},
   {path:'projects/demo/wiki/b.md',data:text('# B\n\nnew b\n')},
   {path:'projects/demo/wiki/same.md',data:text('# Same\n\nsame body\n')},
   {path:'projects/demo/wiki/fresh.md',data:text('# Fresh\n\nnew note\n')},
   {path:'user/profile.md',data:text('# Profile\n\nmore\n')},
   {path:'projects/demo/logs/2026-11-02-deploy.md',data:text('# deploy\n\n배포 기록 본문\n')},
   {path:'README.md',data:text('# readme\n')},
   {path:'.agent-vault/memory.db',data:await memoryDb()},
  ]);
  const plan=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).body as AgentVaultUploadPlan;
  expect(plan.conflictsTotal).toBe(3);
  const byPath=Object.fromEntries(plan.conflicts.map(conflict=>[conflict.path,conflict]));
  expect(byPath['projects/demo/wiki/a.md']).toMatchObject({choices:['replace','keep-both','skip'],existingUpdated:'2026-01-01',uploadedUpdated:'2026-12-01',append:false});
  expect(byPath['user/profile.md']).toMatchObject({append:true,choices:['replace','keep-both','skip']});
  expect(plan.counts).toMatchObject({create:1+1+2,duplicate:2,conflict:3});
  // Skipped and duplicate items by reason: the database record migrated from a legacy note is imported once, from the note.
  const groups=plan.groups.map(group=>group.action+': '+group.reason+' ×'+group.count);
  expect(groups).toEqual(expect.arrayContaining(['duplicate: 같은 기록의 이전 형식 Markdown 파일로 가져옵니다. ×1','skipped: 다른 기록으로 대체된 기록입니다. ×1','skipped: vault 최상위 파일은 가져오지 않습니다. ×1']));
  expect(plan.items.find(item=>item.title==='worktree 기록')?.action).toBe('create');
  const other=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{conflict:'replace'})).body as AgentVaultUploadPlan;
  expect(other.planId).toBe(plan.planId);expect(other.counts.replace).toBe(2);expect(other.counts.append).toBe(1);
  // Apply: keep both for all, but overwrite a.md (with a backup) — in the background, with progress, survivable by a reload.
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/job',{planId:'0123456789abcdef'})).status).toBe(409);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/job',{planId:plan.planId},true)).status).toBe(403);
  vault.slow(40);
  const started=await call('POST','/api/agent-vault/uploads/'+id+'/job',{planId:plan.planId,conflict:'keep-both',resolutions:[{path:'projects/demo/wiki/a.md',choice:'replace'}]});
  expect(started.status,JSON.stringify(started.body)).toBe(200);
  expect(started.body).toMatchObject({state:'running',planId:plan.planId});
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/job',{planId:plan.planId})).status).toBe(409);// already running
  expect((await call('DELETE','/api/agent-vault/uploads/'+id)).status).toBe(409);
  // A reloaded page finds the running job.
  const listed=(await call('GET','/api/agent-vault/uploads/jobs')).body.jobs as AgentVaultUploadJob[];
  expect(listed.find(job=>job.id===id)?.state).toBe('running');
  expect((await call('GET','/api/agent-vault/uploads/jobs',undefined,true)).status).toBe(403);
  const phases=new Set<string>(),progress:number[]=[];
  let job:AgentVaultUploadJob;
  for(;;){
   job=(await call('GET','/api/agent-vault/uploads/'+id+'/job')).body as AgentVaultUploadJob;
   phases.add(job.phase);if(job.phase==='write')progress.push(job.done);
   if(job.state!=='running')break;
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  vault.slow(0);
  expect(job.state,JSON.stringify(job.error)).toBe('done');
  expect([...phases]).toEqual(expect.arrayContaining(['write','done']));
  expect(progress.some((value,index)=>index>0&&value>progress[0]!)).toBe(true);
  expect(job.total).toBeGreaterThan(0);
  expect(job.backup).toBeTruthy();expect(job.bytes.total).toBeGreaterThan(0);expect(job.bytes.done).toBe(job.bytes.total);
  const result=job.result!;
  expect(result.counts).toMatchObject({replaced:1,'kept-both':2,appended:0,failed:0});
  const writes=vault.calls.filter(item=>item.name==='doc_write').map(item=>[item.args.path,item.args.mode,item.args.expectedHash??null]);
  expect(writes).toEqual(expect.arrayContaining([['projects/demo/wiki/a.md','replace','f'.repeat(64)],[expect.stringMatching(/^projects\/demo\/wiki\/b-imported-[0-9a-f]{8}\.md$/),'create',null],[expect.stringMatching(/^user\/profile-imported-[0-9a-f]{8}\.md$/),'append',null],['projects/demo/wiki/fresh.md','create',null]]));
  expect(await readFile(join(result.backup!,'files','projects','demo','wiki','a.md'),'utf8')).toContain('old a');
  // The finished job stays readable (its result) after the session is gone.
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(404);
  expect(((await call('GET','/api/agent-vault/uploads/'+id+'/job')).body as AgentVaultUploadJob).result?.counts.replaced).toBe(1);
  expect((await call('GET','/api/agent-vault/uploads/fedcba9876543210/job')).status).toBe(404);
 },60_000);

 it('has no conflict step when nothing conflicts, and per-item choices only where possible',async()=>{
  const id=await upload([{path:'projects/demo/wiki/new-1.md',data:text('# N1\n\nn1\n')},{path:'projects/demo/wiki/new-2.md',data:text('# N2\n\nn2\n')}]);
  const plan=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).body as AgentVaultUploadPlan;
  expect(plan.conflictsTotal).toBe(0);expect(plan.conflicts).toEqual([]);expect(plan.counts.create).toBe(2);
  await call('DELETE','/api/agent-vault/uploads/'+id);
  expect(effectiveChoice({path:'x',choices:['keep-both','skip']},'replace',new Map())).toBe('skip');
  expect(effectiveChoice({path:'x',choices:['replace','keep-both','skip']},'skip',new Map([['x','replace']]))).toBe('replace');
 });

 it('fails the job without writing when the plan changed since the preview',async()=>{
  const id=await upload([{path:'projects/demo/wiki/c.md',data:text('# C\n\nnew c\n')}]);
  const plan=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).body as AgentVaultUploadPlan;
  expect(plan.conflictsTotal).toBe(1);
  const before=vault.calls.filter(item=>item.name==='doc_write').length;
  // Another mapping makes the cached plan unusable: the job plans again (phase 확인) and refuses the stale id.
  const started=await call('POST','/api/agent-vault/uploads/'+id+'/job',{planId:plan.planId,projectMode:'single',project:'other'});
  expect(started.status).toBe(200);
  let job:AgentVaultUploadJob;
  for(let attempt=0;;attempt++){job=(await call('GET','/api/agent-vault/uploads/'+id+'/job')).body as AgentVaultUploadJob;if(job.state!=='running'||attempt>500)break;await new Promise(resolve=>setTimeout(resolve,10));}
  expect(job).toMatchObject({state:'failed',error:{code:'revision_conflict'}});
  expect(vault.calls.filter(item=>item.name==='doc_write').length).toBe(before);
  // The session is usable again: plan and apply normally.
  const again=(await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).body as AgentVaultUploadPlan;
  const applied=await call('POST','/api/agent-vault/uploads/'+id+'/apply',{planId:again.planId,conflict:'skip'});
  expect(applied.status,JSON.stringify(applied.body)).toBe(200);expect(applied.body.counts.conflict).toBe(1);
  expect(gunzipSync(gzipSync(text('ok'))).toString()).toBe('ok');
 });
});
