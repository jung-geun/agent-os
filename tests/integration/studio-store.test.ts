import {randomUUID} from 'node:crypto';
import {copyFile,cp,mkdir,readdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {Database} from '@agent-os/db';
import {isStructuredKind,readStudioFrameMessage,studioChannel,studioContentHints,studioContentProblem,studioDefaultEntry,studioKinds,studioLimits,StudioPath,StudioSelection,studioStructuredKinds,type StudioStructuredKind} from '@agent-os/contracts/studio';
import {migrateGeneration,migrationsDir,pendingMigrations} from '../../apps/control/src/generation-migrate.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {StudioStore} from '../../apps/control/src/studio-store.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

/* Artifacts (docs/artifacts.md): the store with its limits and immutable versions, the eight kinds, migration 0056 on an existing database. */

const samples:Record<StudioStructuredKind,unknown>={
 document:{blocks:[{type:'markdown',text:'# 보고서\n\n본문'}]},
 slides:{slides:[{layout:'title',elements:[{type:'markdown',x:5,y:10,w:90,h:30,text:'# 제목'},{type:'shape',x:0,y:0,w:10,h:10,shape:'ellipse',fill:'#336699'},
  {type:'image',x:0,y:0,w:10,h:10,src:'data:image/png;base64,iVBORw0KGgo='},{type:'chart',x:0,y:50,w:90,h:50,chart:{type:'bar',categories:['a','b'],series:[{name:'s',values:[1,null]}]}}],notes:'메모'}]},
 spreadsheet:{sheets:[{name:'Sheet1',cells:{A1:{value:'합계'},XFD1048576:{formula:'=SUM(A1:A9)',format:{bold:true,number:'#,##0'}}}}]},
 data:{columns:[{key:'m',type:'text'},{key:'v',type:'number'}],rows:[['1월',3],['2월',null]],charts:[{type:'line',x:'m',y:['v']}]},
 whiteboard:{elements:[{type:'shape',id:'a',x:0,y:0,w:10,h:10,shape:'rect'},{type:'note',id:'n',x:9,y:9,w:9,h:9,text:'메모'},{type:'arrow',id:'r',from:{id:'a'},to:{x:4,y:4}}]},
};
const wrong:Record<StudioStructuredKind,unknown[]>={
 document:[{},{blocks:[{type:'html',text:'<b>'}]},{blocks:[],extra:1}],
 slides:[{slides:[]},{slides:[{layout:'title',elements:[{type:'image',x:0,y:0,w:1,h:1,src:'https://evil.example/x.png'}]}]},
  {slides:[{layout:'blank',elements:[{type:'shape',x:0,y:0,w:1,h:1,shape:'rect',fill:'red;background:url(//evil)'}]}]},
  {slides:[{layout:'blank',elements:[{type:'chart',x:0,y:0,w:1,h:1,chart:{type:'bar',categories:['a'],series:[{name:'s',values:[1,2]}]}}]}]}],
 spreadsheet:[{sheets:[{name:'a',cells:{'1A':{value:1}}}]},{sheets:[{name:'a',cells:{XFE1:{value:1}}}]},{sheets:[{name:'a',cells:{A1:{formula:'SUM(1)'}}}]},{sheets:[{name:'a',cells:{}},{name:'A',cells:{}}]}],
 data:[{columns:[{key:'a',type:'text'}],rows:[['x','y']]},{columns:[{key:'a',type:'text'},{key:'a',type:'text'}],rows:[]},{columns:[{key:'a',type:'text'}],rows:[],charts:[{type:'bar',x:'a',y:['b']}]}],
 whiteboard:[{elements:[{type:'text',id:'a',x:0,y:0,text:'1'},{type:'text',id:'a',x:0,y:0,text:'2'}]},{elements:[{type:'arrow',id:'r',from:{id:'gone'},to:{x:0,y:0}}]}],
};

describe('studio contracts',()=>{
 it('checks each structured kind, and the hint of each kind names a valid shape',()=>{
  expect([...studioStructuredKinds].sort()).toEqual(studioKinds.filter(isStructuredKind).sort());
  for(const kind of studioStructuredKinds){
   const entry=studioDefaultEntry[kind];
   expect(studioContentProblem(kind,{[entry]:JSON.stringify(samples[kind])},entry),kind).toBeNull();
   for(const bad of wrong[kind])expect(studioContentProblem(kind,{[entry]:JSON.stringify(bad)},entry),kind+' '+JSON.stringify(bad)).toContain(studioContentHints[kind]);
   expect(studioContentProblem(kind,{[entry]:'not json'},entry)).toContain('JSON');
   expect(studioContentProblem(kind,{[entry]:JSON.stringify(samples[kind]),'b.json':'{}'},entry)).toContain('파일 하나');
  }
  expect(studioContentProblem('web',{'a.txt':'x'},'a.txt')).toContain('.html');
  expect(studioContentProblem('code',{'a.py':'x'},'b.py')).toContain('없습니다');
 });
 it('accepts plain relative paths only',()=>{
  for(const path of ['index.html','css/style.css','보고서 1.md','a/b/c-d_e.js'])expect(StudioPath.safeParse(path).success,path).toBe(true);
  for(const path of ['','/etc/passwd','../x','a/../b','a//b','./a','a\\b','a\u0000','a<b','a"b',' a','__proto__','x/__proto__','a'.repeat(201)])expect(StudioPath.safeParse(path).success,path).toBe(false);
 });
 it('the viewer takes a message only from its own frame, with this load\'s nonce, in the fixed shape',()=>{
  const frame={},nonce='n'.repeat(24),ready={channel:studioChannel,v:1,nonce,type:'ready'};
  expect(readStudioFrameMessage({source:frame,data:ready},frame,nonce)).toEqual(ready);
  expect(readStudioFrameMessage({source:{},data:ready},frame,nonce)).toBeNull();
  expect(readStudioFrameMessage({source:null,data:ready},null,nonce)).toBeNull();
  expect(readStudioFrameMessage({source:frame,data:{...ready,nonce:'m'.repeat(24)}},frame,nonce)).toBeNull();
  expect(readStudioFrameMessage({source:frame,data:{...ready,extra:1}},frame,nonce)).toBeNull();
  expect(readStudioFrameMessage({source:frame,data:{...ready,type:'eval'}},frame,nonce)).toBeNull();
  expect(StudioSelection.safeParse({text:'가'.repeat(600),tag:'p',selector:'p'}).success).toBe(true);
  expect(StudioSelection.safeParse({text:'가'.repeat(700),tag:'p',selector:'p'}).success).toBe(false);
 });
});

describe('studio store',()=>{
 let f:IntegrationFixture,store:StudioStore,clock:number;
 const audits:[string,Record<string,unknown>][]=[];
 const owner={author:'owner' as const};
 beforeEach(async()=>{f=await integrationFixture();clock=Date.parse('2026-12-22T00:00:00Z');audits.length=0;store=new StudioStore(f.db,{now:()=>new Date(clock+=1000),audit:async(type,payload)=>{audits.push([type,payload]);}});},60_000);
 afterEach(async()=>{await f?.close();},60_000);
 const page=(body='<h1>안녕</h1>')=>({title:'페이지',kind:'web',content:body});

 it('creates every kind and reads it back unchanged',async()=>{
  for(const kind of studioKinds){
   const content=isStructuredKind(kind)?JSON.stringify(samples[kind]):'<p>'+kind+' 한글 🎨</p>';
   const {artifact,version}=await store.create({title:kind,kind,content},owner);
   expect(artifact).toMatchObject({kind,title:kind,currentVersion:1,pinned:false,archivedAt:null,openedAt:null,sessionId:null,runId:null,entry:studioDefaultEntry[kind],frameable:kind==='web'||kind==='design'});
   expect(version).toMatchObject({version:1,author:'owner',note:null,size:Buffer.byteLength(content)+Buffer.byteLength(studioDefaultEntry[kind])});
   expect((await store.read(artifact.id)).content.files).toEqual({[studioDefaultEntry[kind]]:content});
  }
  // One file of any name is the entry; several need the usual one or an explicit entry.
  expect((await store.create({title:'py',kind:'code',files:{'main.py':'print(1)'}},owner)).artifact.entry).toBe('main.py');
  await expect(store.create({title:'x',kind:'code',files:{'a.py':'1','b.py':'2'}},owner)).rejects.toMatchObject({status:422});
  await expect(store.create({title:'x',kind:'web',content:'a',files:{'index.html':'b'}},owner)).rejects.toBeDefined();
  await expect(store.create({title:'x',kind:'other',content:'a'},owner)).rejects.toBeDefined();
 });

 it('holds the limits: 2 MB and 50 files per version, 200 versions',async()=>{
  const room=studioLimits.versionBytes-'index.html'.length;
  const {artifact}=await store.create(page('x'.repeat(room)),owner);
  expect(artifact.size).toBe(studioLimits.versionBytes);
  await expect(store.create(page('x'.repeat(room+1)),owner)).rejects.toBeDefined();
  // Bytes, not characters.
  await expect(store.create(page('가'.repeat(Math.ceil(room/3)+1)),owner)).rejects.toBeDefined();
  const files=(count:number)=>Object.fromEntries(Array.from({length:count},(_,index)=>[index?'f'+index+'.txt':'index.html','x']));
  await store.create({title:'50',kind:'web',files:files(50)},owner);
  await expect(store.create({title:'51',kind:'web',files:files(51)},owner)).rejects.toBeDefined();
  await expect(store.create({title:'0',kind:'web',files:{}},owner)).rejects.toBeDefined();
  await expect(store.create(page('a\u0000b'),owner)).rejects.toBeDefined();
  // An edit cannot grow past the limit either (refused before the text is built).
  const many=(await store.create(page('a'.repeat(1_000_000)),owner)).artifact;
  await expect(store.update(many.id,{edits:[{oldText:'a',newText:'b'.repeat(1_000_000),replaceAll:true}]},owner)).rejects.toMatchObject({status:422});
  const small=(await store.create(page('0'),owner)).artifact;
  for(let index=1;index<studioLimits.versions;index++)await store.update(small.id,{content:String(index)},owner);
  await expect(store.update(small.id,{content:'one more'},owner)).rejects.toMatchObject({code:'capacity_exceeded',status:409});
  await expect(store.restore(small.id,1,{},owner)).rejects.toMatchObject({code:'capacity_exceeded'});
  expect((await store.get(small.id)).versions).toHaveLength(200);
  expect((await store.read(small.id)).content.files['index.html']).toBe('199');
 },60_000);

 it('adds immutable versions: whole files, the entry file, exact edits, restore',async()=>{
  const {artifact:{id},version:first}=await store.create({title:'앱',kind:'web',files:{'index.html':'<p>one one</p>','app.js':'let a=1;'}},owner);
  const edited=await store.update(id,{edits:[{path:'app.js',oldText:'a=1',newText:'a=$&2'},{oldText:'one',newText:'two',replaceAll:true}],note:'고침'},{author:'agent'});
  expect(edited).toMatchObject({changed:true,version:{version:2,author:'agent',note:'고침'},artifact:{currentVersion:2}});
  expect((await store.read(id)).content.files).toEqual({'index.html':'<p>two two</p>','app.js':'let a=$&2;'});
  await expect(store.update(id,{edits:[{oldText:'two',newText:'x'}]},owner)).rejects.toThrow(/2번/);
  await expect(store.update(id,{edits:[{oldText:'missing',newText:'x'}]},owner)).rejects.toThrow(/찾지 못/);
  await expect(store.update(id,{edits:[{path:'no.js',oldText:'a',newText:'x'}]},owner)).rejects.toThrow(/없는 파일/);
  await expect(store.update(id,{content:'a',edits:[{oldText:'a',newText:'x'}]},owner)).rejects.toBeDefined();
  // `content` replaces the entry only; the same content adds nothing.
  await store.update(id,{content:'<p>three</p>'},owner);
  expect(Object.keys((await store.read(id)).content.files).sort()).toEqual(['app.js','index.html']);
  expect(await store.update(id,{content:'<p>three</p>'},owner)).toMatchObject({changed:false,version:{version:3}});
  await expect(store.update(id,{content:'late',baseVersion:2},owner)).rejects.toMatchObject({code:'revision_conflict',status:409});
  const restored=await store.restore(id,1,{},owner);
  expect(restored).toMatchObject({changed:true,version:{version:4,sha256:first.sha256,note:'버전 1에서 되돌림'}});
  await expect(store.restore(id,9,{},owner)).rejects.toMatchObject({status:404});
  // Every earlier version is still what it was.
  expect((await store.read(id,1)).content).toMatchObject({sha256:first.sha256,createdAt:first.createdAt,files:{'index.html':'<p>one one</p>','app.js':'let a=1;'}});
  expect((await store.read(id,2)).content.files['index.html']).toBe('<p>two two</p>');
  expect((await store.get(id)).versions.map(item=>item.version)).toEqual([4,3,2,1]);
  await expect(store.read(randomUUID())).rejects.toMatchObject({status:404});
 });

 it('never leaves two writers on the same version',async()=>{
  const {artifact:{id}}=await store.create(page('0'),owner);
  await Promise.all(Array.from({length:10},(_,index)=>store.update(id,{content:'w'+index},owner)));
  expect((await store.get(id)).versions.map(item=>item.version)).toEqual([11,10,9,8,7,6,5,4,3,2,1]);
 });

 it('keeps structured kinds valid on every change',async()=>{
  const {artifact:{id}}=await store.create({title:'데이터',kind:'data',content:JSON.stringify(samples.data)},owner);
  await expect(store.update(id,{edits:[{oldText:'"type":"text"',newText:'"type":"nope"'}]},owner)).rejects.toThrow(/형식/);
  await store.update(id,{edits:[{oldText:'1월',newText:'3월'}]},owner);
  expect((await store.get(id)).artifact.currentVersion).toBe(2);
 });

 it('lists by search, kind, pinned and archived, pinned first, then the latest change',async()=>{
  const make=async(title:string,kind='web')=>(await store.create({title,kind,content:'<p>'+title+'</p>'},owner)).artifact.id;
  const a=await make('Sales Report'),b=await make('100%_done'),c=await make('코드','code');
  const titles=async(filter={})=>(await store.list(filter)).items.map(item=>item.title);
  expect(await titles()).toEqual(['코드','100%_done','Sales Report']);
  await store.patch(a,{pinned:true});
  expect(await titles()).toEqual(['Sales Report','코드','100%_done']);
  await store.update(b,{content:'new'},owner);
  expect(await titles()).toEqual(['Sales Report','100%_done','코드']);
  expect(await titles({search:'sales'})).toEqual(['Sales Report']);
  expect(await titles({search:'%_'})).toEqual(['100%_done']);
  expect(await titles({search:"' OR 1=1 --"})).toEqual([]);
  expect(await titles({kind:'code'})).toEqual(['코드']);
  expect(await titles({pinned:true})).toEqual(['Sales Report']);
  expect(await titles({pinned:false})).toEqual(['100%_done','코드']);
  await store.patch(c,{archived:true});
  expect(await titles()).toEqual(['Sales Report','100%_done']);
  expect(await titles({archived:'only'})).toEqual(['코드']);
  expect(await titles({archived:'all'})).toHaveLength(3);
  expect(await store.list({archived:'all',limit:1,offset:1})).toMatchObject({total:3,items:[{title:'100%_done'}]});
  expect((await store.patch(c,{archived:false})).archivedAt).toBeNull();
  // Pinning and archiving are not changes of the artifact, a new title is.
  const before=(await store.get(c)).artifact;
  expect((await store.patch(c,{pinned:true})).updatedAt).toBe(before.updatedAt);
  expect((await store.patch(c,{title:'새 이름'})).updatedAt).not.toBe(before.updatedAt);
  expect((await store.opened(c)).openedAt).toEqual(expect.any(String));
  await expect(store.patch(c,{})).rejects.toBeDefined();
  await expect(store.opened(randomUUID())).rejects.toMatchObject({status:404});
 });

 it('deletes for the owner in person only, with a confirmation, and all versions go',async()=>{
  const {artifact:{id}}=await store.create(page(),owner);await store.update(id,{content:'2'},owner);
  await expect(store.delete(f.owner,id)).rejects.toMatchObject({status:422});
  await expect(store.delete(f.owner,id,{confirm:'yes'})).rejects.toMatchObject({status:422});
  await expect(store.delete({...f.owner,delegated:true},id,{confirm:true})).rejects.toMatchObject({status:403});
  await expect(store.delete({...f.owner,kind:'agent'},id,{confirm:true})).rejects.toMatchObject({status:403});
  expect(await store.delete(f.owner,id,{confirm:true})).toEqual({id,versions:2});
  expect(audits).toEqual([['studio.deleted',{artifactId:id,versions:2}]]);
  await expect(store.get(id)).rejects.toMatchObject({status:404});
  expect((await f.db.sql`SELECT 1 FROM studio_artifact_versions`).length).toBe(0);
 });

 it('applies the writer\'s sanitizer to what it wrote, not to files it left alone',async()=>{
  const {artifact:{id}}=await store.create({title:'t',kind:'web',files:{'index.html':'SECRET','b.txt':'SECRET'}},owner);
  await store.update(id,{edits:[{path:'b.txt',oldText:'SECRET',newText:'SEC'},{path:'b.txt',oldText:'SEC',newText:'SECRET!'}],note:'SECRET'},{author:'agent',sanitize:text=>text.replaceAll('SECRET','***')});
  const {content}=await store.read(id);
  expect(content).toMatchObject({note:'***',files:{'index.html':'SECRET','b.txt':'***!'}});
 });
});

describe('migration 0056 on an existing database',()=>{
 it('is an expand migration that only adds the two tables',async()=>{
  const sql=await readFile(join(migrationsDir,'0056_studio_artifacts.sql'),'utf8');
  expect(classifyMigration('0056_studio_artifacts.sql',sql)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  expect([...sql.matchAll(/CREATE TABLE (\w+)/g)].map(match=>match[1])).toEqual(['studio_artifacts','studio_artifact_versions']);
  expect(sql).not.toMatch(/ALTER TABLE/);
 });
 it('applies to a database with conversations and run artifacts, keeps them, and a deleted conversation leaves its artifacts',async()=>{
  const f=await integrationFixture();
  try{
   const older=join(f.root,'older');await mkdir(older);
   for(const name of (await readdir(migrationsDir)).filter(name=>name.endsWith('.sql')&&name<'0056'))await copyFile(join(migrationsDir,name),join(older,name));
   // Up to 0056 itself: what later releases add (0089 needs a restart) is not this test's.
   const studio=join(f.root,'studio');await cp(older,studio,{recursive:true});await copyFile(join(migrationsDir,'0056_studio_artifacts.sql'),join(studio,'0056_studio_artifacts.sql'));
   const privateDir=join(f.root,'old-private');await mkdir(privateDir);
   const databasePath=join(privateDir,'agent-os.db'),db=new Database(databasePath);
   try{
    await db.migrate(older);
    const session=randomUUID(),run=randomUUID();
    await db.sql`INSERT INTO native_sessions(id,channel,title) VALUES(${session},'console','이전 대화')`;
    await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${session},'main','hi',${'0'.repeat(64)},'succeeded')`;
    const columns=()=>db.raw.prepare('SELECT name,type FROM pragma_table_info(?)').all('artifacts');
    const before=columns();expect(before.length).toBeGreaterThan(0);
    expect(await pendingMigrations(db)).toContain('0056_studio_artifacts.sql');
    expect((await migrateGeneration(db,{databasePath,privateDir,version:'9.9.9',dir:studio})).applied).toEqual(['0056_studio_artifacts.sql']);
    expect(columns()).toEqual(before);
    expect((await db.sql`SELECT title FROM native_sessions`)[0]!.title).toBe('이전 대화');
    await db.migrate();
    const store=new StudioStore(db),{artifact}=await store.create({title:'x',kind:'web',content:'<p>x</p>'},{author:'agent',sessionId:session,runId:run});
    expect(artifact).toMatchObject({sessionId:session,runId:run});
    await db.sql`DELETE FROM native_runs WHERE id=${run}`;await db.sql`DELETE FROM native_sessions WHERE id=${session}`;
    expect((await store.get(artifact.id)).artifact).toMatchObject({sessionId:null,runId:null,currentVersion:1});
    await db.migrate();
   }finally{await db.close();}
  }finally{await f.close();}
 },60_000);
});
