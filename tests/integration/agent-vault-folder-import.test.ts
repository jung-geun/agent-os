import {mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {AppError,type Principal} from '@agent-os/contracts';
import {agentVaultUnreadableReason,agentVaultUploadSkip} from '@agent-os/contracts/agent-vault';
import {AgentVaultService,registerAgentVaultRoutes} from '../../apps/control/src/agent-vault-service.ts';
import {AgentVault,findVaultBundle} from '../../apps/control/src/native-memory.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {readPickedFile,describeUploadError} from '../../apps/web/src/agent-vault-upload.tsx';

/*
 * Import from a folder on the AgentOS computer, and the browser-side reader that skips files which changed after they were picked.
 * Everything runs in temporary directories (the owner's vaults are never opened).
 */
const bundle=await findVaultBundle([process.env.AGENTOS_VAULT_BUNDLE??'',join(homedir(),'Library','Application Support','AgentOS','tools','agent-vault'),join(homedir(),'.agents','skills','agent-vault')].filter(Boolean));
if(!bundle)console.warn('agent-vault-folder-import.test: Agent Vault bundle not installed; bundle-backed tests are skipped.');
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const fakeAuth=(()=>{const pick=async(headers:Headers)=>headers.get('x-test-agent')?{...owner,delegated:true}:owner;return {ownerPrincipal:pick,requireOwnerMutation:pick} as unknown as AuthService;})();

describe('files that cannot be read (browser reader)',()=>{
 const domError=(name:string)=>Object.assign(new Error('The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.'),{name});
 const fake=(size:number,read:()=>Promise<ArrayBuffer>)=>({size,arrayBuffer:read}) as unknown as File;
 const noWait=async()=>undefined;
 it('retries a NotReadableError once and then succeeds',async()=>{
  let calls=0;
  const result=await readPickedFile(fake(3,async()=>{if(calls++===0)throw domError('NotReadableError');return new Uint8Array([1,2,3]).buffer;}),{wait:noWait});
  expect(result.ok).toBe(true);expect(calls).toBe(2);
 });
 it('skips a file that stays unreadable, vanished (NotFoundError) or changed size, with the Korean reason',async()=>{
  for(const read of [async()=>{throw domError('NotReadableError');},async()=>{throw domError('NotFoundError');},async()=>new ArrayBuffer(5)]){
   const result=await readPickedFile(fake(3,read),{wait:noWait});
   expect(result).toMatchObject({ok:false,reason:agentVaultUnreadableReason});
  }
  expect(agentVaultUnreadableReason).toBe('선택한 뒤 바뀌었거나 읽을 수 없음');
  expect(describeUploadError(domError('NotReadableError'))).toMatch(/다시 골라|경로로 가져오기/);
 });
 it('never uploads SQLite side files',()=>{
  for(const path of ['.agent-vault/memory.db-wal','.agent-vault/memory.db-shm','.agent-vault/memory.db-journal','a/b.md-journal'])expect(agentVaultUploadSkip(path,10),path).toMatch(/SQLite 보조 파일/);
  expect(agentVaultUploadSkip('.agent-vault/memory.db',10)).toBeNull();
 });
});

describe.skipIf(bundle===null)('import from a folder path on the AgentOS computer',()=>{
 let dir:string,vault:AgentVault,service:AgentVaultService,app:FastifyInstance,source:string,outside:string,live:DatabaseSync;
 beforeAll(async()=>{
  dir=await mkdtemp(join(tmpdir(),'aos-vault-folder-'));
  outside=join(dir,'outside');await mkdir(outside,{recursive:true});await writeFile(join(outside,'secret.md'),'# outside\n\nnot to be read through a link\n');
  vault=new AgentVault({bundle:bundle!,vaultPath:join(dir,'vault'),homePath:join(dir,'home')});
  service=new AgentVaultService(vault,{uploads:{stagingDir:join(dir,'private','tmp','agent-vault-uploads'),backupDir:join(dir,'backups'),forbidden:[join(dir,'private')]}});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):reply.code(error instanceof Error&&error.name==='ZodError'?422:(error as {statusCode?:number}).statusCode??500).send({error:{code:'invalid_input',message:error instanceof Error?error.message:String(error)}}));
  registerAgentVaultRoutes(app,{service,auth:fakeAuth});await app.ready();
  // A source vault whose database is live: WAL mode, still open, with rows only the log holds.
  source=join(dir,'source');
  for(const path of ['projects/ext/wiki/a.md','projects/ext/wiki/b.md','shared/knowledge/s.md','user/u.md'])await mkdir(join(source,path,'..'),{recursive:true}).then(()=>writeFile(join(source,path),'# '+path+'\n\nbody of '+path+'\n'));
  await mkdir(join(source,'.agent-vault'),{recursive:true});
  live=new DatabaseSync(join(source,'.agent-vault','memory.db'));
  live.exec('PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE memories(id INTEGER PRIMARY KEY,scope TEXT,project TEXT,title TEXT,content TEXT,tags TEXT,status TEXT,kind TEXT)');
  const add=live.prepare("INSERT INTO memories(scope,project,title,content,tags,status,kind) VALUES('project','ext',?,?,'[]','active','knowledge')");
  for(let index=0;index<50;index++)add.run('live memory '+index,'content '+index+' written while the vault is in use');
  await writeFile(join(source,'.agent-vault','notes.json'),'{}');
  await mkdir(join(source,'.git'));await writeFile(join(source,'.git','x.md'),'# git\n');
  await mkdir(join(source,'node_modules','p'),{recursive:true});await writeFile(join(source,'node_modules','p','i.md'),'# nm\n');
  await writeFile(join(source,'image.png'),Buffer.alloc(8));
  await symlink(join(outside,'secret.md'),join(source,'projects','ext','wiki','link.md'));
  await symlink(outside,join(source,'projects','ext','linked-dir'));
 },60_000);
 afterAll(async()=>{try{live?.close();}catch{/* closed */}await app?.close();await vault?.close();if(dir)await rm(dir,{recursive:true,force:true});});
 const call=async(method:'POST'|'DELETE',url:string,body?:unknown,agent=false)=>{
  const reply=await app.inject({method,url,...body===undefined?{}:{payload:body as object},headers:agent?{'x-test-agent':'1'}:{}});
  return {status:reply.statusCode,body:reply.json() as Record<string,any>};
 };
 const fromPath=(path:string,agent=false)=>call('POST','/api/agent-vault/uploads/from-path',{path},agent);

 it('copies a live WAL database consistently, leaves out side files, links and hidden folders, and continues into the plan',async()=>{
  // The database has -wal and -shm files next to it while it is open (the skill is using it).
  expect(await readFile(join(source,'.agent-vault','memory.db-wal')).then(data=>data.length>0)).toBe(true);
  const writer=setInterval(()=>{try{live.exec("INSERT INTO memories(scope,project,title,content,tags,status,kind) VALUES('project','ext','late','written during the copy','[]','active','knowledge')");}catch{/* busy */}},1);
  const scanned=await fromPath(source);
  clearInterval(writer);
  expect(scanned.status,JSON.stringify(scanned.body)).toBe(200);
  const body=scanned.body;
  expect(body.database).toBe('copied');
  expect(body.uploaded).toBe(5);// four notes + the database
  const reasons=Object.fromEntries((body.skipped as {reason:string;count:number}[]).map(item=>[item.reason,item.count]));
  expect(reasons['심볼릭 링크(따라가지 않음)']).toBe(2);
  expect(reasons['SQLite 보조 파일(-wal·-shm·-journal)']).toBeGreaterThanOrEqual(1);
  expect(reasons['숨김 파일·폴더']).toBeGreaterThanOrEqual(1);
  expect(reasons['node_modules']).toBe(1);
  const planned=await call('POST','/api/agent-vault/uploads/'+body.session.id+'/plan',{});
  expect(planned.status,JSON.stringify(planned.body)).toBe(200);
  expect(planned.body.detected.memories).toBeGreaterThanOrEqual(50);
  const paths=(planned.body.items as {path:string}[]).map(item=>item.path);
  expect(paths.some(path=>path.includes('link.md')||path.includes('secret'))).toBe(false);
  expect(planned.body.counts.create).toBeGreaterThanOrEqual(54);
  await call('DELETE','/api/agent-vault/uploads/'+body.session.id);
 },60_000);

 it('refuses relative, missing, non-directory, symlink, private and own-vault paths, and agents',async()=>{
  expect((await fromPath('relative/folder')).status).toBe(422);
  expect((await fromPath('/tmp/../etc')).status).toBe(422);
  expect((await fromPath(join(dir,'nope'))).status).toBe(404);
  expect((await fromPath(join(outside,'secret.md'))).status).toBe(422);
  expect((await fromPath(join(source,'projects','ext','linked-dir'))).status).toBe(422);
  await mkdir(join(dir,'private','tmp'),{recursive:true});await writeFile(join(dir,'private','tmp','x.md'),'# private\n');
  expect((await fromPath(join(dir,'private'))).status).toBe(403);
  expect((await fromPath(join(dir,'private','tmp'))).status).toBe(403);
  expect((await fromPath(dir)).status).toBe(403);// contains the private folder
  expect((await fromPath(join(dir,'vault'))).status).toBe(403);// the vault itself
  expect((await fromPath(source,true)).status).toBe(403);// agent credentials: owner only
  expect((await call('POST','/api/agent-vault/uploads/0123456789abcdef/skipped',{files:[{path:'a.md',reason:'x'}]},true)).status).toBe(403);
 },30_000);

 it('stops expecting files the browser reported as unreadable, and plans the rest',async()=>{
  const started=await call('POST','/api/agent-vault/uploads',{files:3,bytes:100});
  const id=started.body.id as string;
  const sent=await call('POST','/api/agent-vault/uploads/'+id+'/chunks',{path:'a.md',offset:0,total:4,data:Buffer.from('# a\n').toString('base64')});
  expect(sent.body.received).toMatchObject({files:1,complete:1,bytes:4});
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(409);
  const skipped=await call('POST','/api/agent-vault/uploads/'+id+'/skipped',{files:[{path:'b.md',reason:agentVaultUnreadableReason},{path:'.agent-vault/memory.db',reason:agentVaultUnreadableReason}]});
  expect(skipped.status,JSON.stringify(skipped.body)).toBe(200);
  expect(skipped.body.expected.files).toBe(1);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/skipped',{files:[{path:'b.md',reason:'again'}]})).body.expected.files).toBe(1);
  expect((await call('POST','/api/agent-vault/uploads/'+id+'/plan',{})).status).toBe(200);
  await call('DELETE','/api/agent-vault/uploads/'+id);
 });

 it('previews a few thousand files quickly (scan, copy and plan)',async()=>{
  const big=join(dir,'big');const count=3000;
  for(let group=0;group<30;group++){
   const folder=join(big,'projects','bulk'+group%3,'wiki','g'+group);await mkdir(folder,{recursive:true});
   await Promise.all(Array.from({length:count/30},(_,index)=>writeFile(join(folder,'n'+index+'.md'),'# Note '+group+'-'+index+'\n\nBody '+group+'-'+index+' '.repeat(index%7)+'text\n')));
  }
  const started=Date.now();
  const scanned=await fromPath(big);
  expect(scanned.status,JSON.stringify(scanned.body)).toBe(200);
  expect(scanned.body.uploaded).toBe(count);
  const copied=Date.now()-started;
  const planned=await call('POST','/api/agent-vault/uploads/'+scanned.body.session.id+'/plan',{});
  expect(planned.status,JSON.stringify(planned.body)).toBe(200);
  expect(planned.body.counts.create).toBe(count);
  console.warn('agent-vault-folder-import: '+count+' files copied in '+copied+' ms, planned in '+(Date.now()-started-copied)+' ms');
  expect(copied).toBeLessThan(15_000);
  expect(Date.now()-started).toBeLessThan(150_000);
  const applyStarted=Date.now();
  const applied=await call('POST','/api/agent-vault/uploads/'+scanned.body.session.id+'/apply',{planId:planned.body.planId});
  expect(applied.status,JSON.stringify(applied.body).slice(0,500)).toBe(200);
  expect(applied.body.counts.created).toBe(count);
  console.warn('agent-vault-folder-import: applied '+count+' notes in '+(Date.now()-applyStarted)+' ms');
 },600_000);
});
