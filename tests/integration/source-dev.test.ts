import Fastify from 'fastify';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {chmod,cp,lstat,mkdir,mkdtemp,readFile,realpath,rm,stat,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {SOURCE_PATCH_FORMAT,SourcePatch,sourcePatchPathProblem,sourceSnapshotExclusion} from '@agent-os/contracts/source-dev';
import {collectLibrarySnapshot,libraryVolumeName,workVolumeName,type LibrarySnapshot} from '@agent-os/runtime';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {LibraryService,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {SourceDevService,registerSourceDevRoutes,type SourceVerifier} from '../../apps/control/src/source-dev.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {PrivateStore} from '../../apps/control/src/config.ts';
import type {ShellService} from '../../apps/control/src/shell.ts';
import {StandaloneControlService,readStandaloneControlToken,setStandaloneControlCapabilities} from '../../apps/control/src/standalone-control.ts';
import {parseSourceInput} from '../../packages/openclaw-agentos-control/source-dev.ts';
import {agentServices} from './services.ts';
import {digest,integrationFixture,type IntegrationFixture} from './fixtures.ts';

// Real database, scheduler, library seed, orchestration and filesystem apply. Only Docker volume storage is recorded in memory,
// artifact rows stand in for the runner transport, and tsc is an injected verifier: no sandbox, model or inference.
const spec={id:'fixture-source-model',name:'Synthetic source fixture',api:'openai-responses',provider:'openai',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const helper=join(import.meta.dirname,'../../apps/control/src/source-dev-skill/agentos-source.mjs');
const envSecret='SYNTHETIC-ENV-NOT-A-SECRET',keySecret='SYNTHETIC-PRIVATE-KEY-NOT-REAL';
const authority=(capabilities:string[]=['source:develop'],id=randomUUID(),assertCurrent=async()=>{})=>({actor:{kind:'main' as const,id:'external:'+id},capabilities,assertCurrent});
interface Child {run_id:string;agent_id:string;session_id:string;snapshot:{base_manifest_hash:string;files:number;excluded:Record<string,number>}}
const fileEntry=(path:string,after:string|Buffer,before?:string)=>{const bytes=Buffer.from(after);return {path,op:before===undefined?'create':'modify',before_sha256:before===undefined?null:digest(before),after_sha256:digest(bytes),after_base64:bytes.toString('base64')};};
const patchOf=<T,>(base:string,files:T[],summary?:string)=>({format:SOURCE_PATCH_FORMAT,base_manifest_hash:base,...summary?{summary}:{},files});
async function tree(root:string,files:Record<string,string|Buffer>){for(const [path,content] of Object.entries(files)){const full=join(root,path);await mkdir(dirname(full),{recursive:true});await writeFile(full,content);}return root;}
const repository={'package.json':JSON.stringify({name:'agent-os',private:true}),'tsconfig.json':'{}\n','apps/control/src/a.ts':'export const a=1;\n','apps/control/src/b.ts':'export const b=2;\n','packages/db/migrations/0001_init.sql':'SELECT 1;\n','README.md':'# AgentOS\n'};

describe('AgentOS source development: snapshot, proposal, owner apply and rollback',()=>{
 let f:IntegrationFixture,models:ModelConnectionService;
 beforeEach(async()=>{f=await integrationFixture();models=new ModelConnectionService(join(f.root,'central-providers'));},60000);
 afterEach(async()=>{await models?.close();await f?.close();},60000);
 async function setup(){
  const connectionId=randomUUID(),directory=join(f.root,'central-providers',connectionId);
  await mkdir(directory,{recursive:true,mode:0o700});
  await writeFile(join(directory,'connection.json'),JSON.stringify({id:connectionId,providerId:'openai',label:'Synthetic source connection',methodId:'fixture-protocol',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{},profiles:[],config:{},models:[{...spec,baseUrl:'https://fixture.invalid/v1'}]}),{mode:0o600});
  const appended:{agentId:string;snapshot:LibrarySnapshot}[]=[];
  const volumes:LibraryVolumes={async ensure(id){return {workVolume:workVolumeName(id),libraryVolume:libraryVolumeName(id)};},async appendSnapshot(agentId,snapshot){appended.push({agentId,snapshot});return '/sandbox/library/profiles/'+snapshot.profileHash;}};
  const library=new LibraryService(f.db,f.config,volumes,models),agents=await agentServices(f);agents.dependencies.library=library;agents.dependencies.models=models;
  await library.seedDefaults(f.owner);
  await f.db.sql`INSERT INTO settings(key,value) VALUES('admission',${f.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await f.db.sql`UPDATE scheduler_limits SET max_runs=8,max_sandboxes=8 WHERE singleton`;
  const verifier={available:true,exitCode:0 as number|null,output:'',calls:0,gate:null as Promise<void>|null,entered:Promise.withResolvers<void>(),
   async probe(){return this.available?{available:true as const,command:'fake tsc'}:{available:false as const,reason:'synthetic: TypeScript missing'};},
   async run(root:string){this.calls++;this.entered.resolve();if(this.gate)await this.gate;return {command:'fake tsc',exitCode:this.exitCode,signal:null,timedOut:false,durationMs:1,output:this.output.replaceAll('<ROOT>',root),settled:true};}};
  const make=(verify:SourceVerifier=verifier)=>new SourceDevService({db:f.db,home:f.config.home,privateDir:f.config.privateDir,artifactsDir:join(f.config.home,'artifacts'),volumes,spawn:(a,input,journal,hooks)=>agents.orchestration.mainSource(a,input,journal,hooks),verifier:verify});
  const root=await tree(join(f.root,'checkout','agent-os'),repository);
  return {service:make(),make,verifier,appended,agents,root,connectionId};
 }
 async function artifact(child:Pick<Child,'run_id'|'agent_id'|'session_id'>,body:unknown){
  const bytes=Buffer.isBuffer(body)?body:Buffer.from(typeof body==='string'?body:JSON.stringify(body)),directory=join(f.config.home,'artifacts');
  const [row]=await f.db.sql`INSERT INTO artifacts(run_id,agent_id,session_id,opaque_runner_id,sha256,media_type,size_bytes) VALUES(${child.run_id},${child.agent_id},${child.session_id},${randomUUID()},${digest(bytes)},'application/json',${bytes.length}) RETURNING id`;
  await mkdir(directory,{recursive:true,mode:0o700});await writeFile(join(directory,String(row!.id)),bytes,{mode:0o600});
  await f.db.sql`UPDATE artifacts SET state='stored',storage_path=${join(directory,String(row!.id))},stored_at=now() WHERE id=${row!.id}`;
  return String(row!.id);
 }
 async function developed(context:{service:SourceDevService;root:string;connectionId:string},main=authority(),key='dev-'+randomUUID()){
  await context.service.registerRoot(f.owner,{path:context.root});
  return await context.service.agentAction(main,{action:'develop',task:'Add a constant',idempotency_key:key,model_connection_id:context.connectionId,model:spec.id}) as Child;
 }
 const state=async(id:string)=>String((await f.db.sql`SELECT state FROM source_patches WHERE id=${id}`)[0]!.state);

 it('registers only a real, symlink-free AgentOS checkout outside the data home and frozen stages; delegated principals are refused',async()=>{
  const {service,root}=await setup();
  await symlink(dirname(root),join(f.root,'linked'));
  const notAgentOs=await tree(join(f.root,'other'),{...repository,'package.json':JSON.stringify({name:'something-else'})});
  const noControl=await tree(join(f.root,'bare'),{'package.json':JSON.stringify({name:'agent-os'})});
  const inHome=await tree(join(f.config.home,'repo'),repository);
  const frozen=await tree(join(f.root,'agent-os-frozen-stage-20261107','tree'),repository);
  for(const path of ['relative/agent-os',root+'/',join(f.root,'linked','agent-os'),join(f.root,'missing'),notAgentOs,noControl,inHome,frozen])await expect(service.registerRoot(f.owner,{path})).rejects.toMatchObject({status:422});
  expect(await f.db.sql`SELECT 1 FROM settings WHERE key='source-dev:root'`).toHaveLength(0);
  const delegated={...f.owner,delegated:true as const};
  for(const call of [()=>service.registerRoot(delegated,{path:root}),()=>service.rootView(delegated),()=>service.clearRoot(delegated),()=>service.list(delegated,{}),()=>service.detail(delegated,randomUUID()),()=>service.decide(delegated,randomUUID(),{decision:'reject',confirm:'a'.repeat(12)}),()=>service.rollback(delegated,randomUUID(),{confirm:'a'.repeat(12)})])await expect(call()).rejects.toMatchObject({status:403});
  const view=await service.registerRoot(f.owner,{path:root});
  expect(view.root).toMatchObject({valid:true,problem:null,verification:{available:true}});
  expect((await service.clearRoot(f.owner)).root).toBeNull();
 },60000);

 it('snapshots without secrets or excluded trees, attaches the snapshot to the agentos-dev child and records only its manifest',async()=>{
  const context=await setup(),{service,appended,root}=context;
  await tree(root,{'.env':'TOKEN='+envSecret,'scripts/id_ed25519':keySecret,'.git/config':'[core]\n','.private-store/value':'private','.qa/proof.json':'{}','node_modules/dep/index.js':'module.exports=1','apps/web/dist/index.html':'<html>','.build/out':'x','coverage/lcov.info':'x','.gstack/notes':'x','apps/control/src/big.txt':Buffer.alloc(1024*1024+1,97)});
  const main=authority();
  await expect(service.agentAction(main,{action:'develop',task:'x',idempotency_key:'no-root',model_connection_id:context.connectionId,model:spec.id})).rejects.toMatchObject({code:'source_root_not_registered'});
  const child=await developed(context,main,'dev-1');
  expect(child.snapshot).toMatchObject({files:6,excluded:{env:1,credential:1,vcs:1,private:1,qa:1,dependencies:1,'build-output':3,hidden:1,oversize:1}});
  const attached=appended.find(item=>item.snapshot.profileHash===child.snapshot.base_manifest_hash)!;
  expect(attached.agentId).toBe(child.agent_id);
  expect(attached.snapshot.files.map(file=>file.path)).toEqual(Object.keys(repository).sort());
  expect(JSON.stringify(attached.snapshot)).not.toContain(Buffer.from(envSecret).toString('base64').slice(0,16));
  expect(JSON.stringify(appended)).not.toContain(Buffer.from(keySecret).toString('base64').slice(0,16));
  const [run]=await f.db.sql`SELECT actor,root_path,manifest,file_count FROM source_dev_runs WHERE run_id=${child.run_id}`;
  expect(run).toMatchObject({actor:'main:'+main.actor.id,root_path:root,file_count:6});expect(run!.manifest['apps/control/src/a.ts']).toBe(digest(repository['apps/control/src/a.ts']));
  // The child gets only the reviewed sandbox authority: no host, guest or spawning permissions.
  expect((await f.db.sql`SELECT permissions FROM agent_access WHERE agent_id=${child.agent_id}`)[0]!.permissions.sort()).toEqual(['artifact:publish','memory:local','sandbox:exec','skill:read']);
  // Idempotent replay neither re-spawns nor re-records.
  expect((await service.agentAction(main,{action:'develop',task:'Add a constant',idempotency_key:'dev-1',model_connection_id:context.connectionId,model:spec.id}) as Child).run_id).toBe(child.run_id);
  expect(await f.db.sql`SELECT 1 FROM source_dev_runs`).toHaveLength(1);
  const status=await service.agentAction(main,{action:'status',run_id:child.run_id}) as {enabled:boolean;snapshot:{within_limits:boolean};run:{run_id:string;artifacts:unknown[]}};
  expect(status).toMatchObject({enabled:true,snapshot:{within_limits:true},run:{run_id:child.run_id,artifacts:[]}});
  await expect(service.agentAction(authority(),{action:'status',run_id:child.run_id})).rejects.toMatchObject({code:'not_found'});
  // A root over the 10,000-file library limit is refused with the exact reason, never truncated.
  const huge=join(root,'apps','generated');await mkdir(huge,{recursive:true});
  for(let start=0;start<10_000;start+=500)await Promise.all(Array.from({length:500},(_,index)=>writeFile(join(huge,'f'+(start+index)+'.ts'),'x')));
  await expect(service.agentAction(main,{action:'develop',task:'x',idempotency_key:'too-big',model_connection_id:context.connectionId,model:spec.id})).rejects.toMatchObject({code:'capacity_exceeded',message:expect.stringContaining('10,000')});
  expect(await f.db.sql`SELECT 1 FROM source_dev_runs`).toHaveLength(1);
 },120000);

 it('ingests only valid patches from the caller\'s own run and artifact, idempotently and without storing file contents',async()=>{
  const context=await setup(),{service}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  const valid=patchOf(base,[fileEntry('apps/control/src/a.ts','export const a=1;\nexport const c=3;\n',repository['apps/control/src/a.ts']),fileEntry('tests/integration/new.test.ts','// new\n')],'Adds c');
  const id=await artifact(child,valid);
  // Another main source, or an artifact of another run, is indistinguishable from a missing one.
  await expect(service.agentAction(authority(),{action:'propose_patch',run_id:child.run_id,artifact_id:id})).rejects.toMatchObject({code:'not_found'});
  const second=await developed(context,main);
  await expect(service.agentAction(main,{action:'propose_patch',run_id:second.run_id,artifact_id:id})).rejects.toMatchObject({code:'not_found'});
  const refused=async(files:unknown[],baseHash=base)=>{const artifactId=await artifact(child,patchOf(baseHash,files));await expect(service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:artifactId})).rejects.toMatchObject({status:422});};
  await refused([fileEntry('apps/control/src/x.ts','x\n')],'f'.repeat(64));
  for(const path of ['../escape.ts','apps/../package.json','/etc/passwd','apps//x.ts'])await refused([fileEntry(path,'x\n')]);
  for(const path of ['package.json','apps/control/package.json','pnpm-lock.yaml','infra/agent.Dockerfile','infra/image-identities.json','infra/desktop/source-identity.json','vendor/x.tgz','.env','apps/.hidden/x.ts','apps/control/src/.env.local','apps/node_modules/x.js','packages/db/migrations/0003_skip.sql','packages/db/migrations/0002_Bad-Name.sql','scripts/id_ed25519','tsconfig.json'])await refused([fileEntry(path,'x\n')]);
  await refused([fileEntry('packages/db/migrations/0001_init.sql','SELECT 2;\n',repository['packages/db/migrations/0001_init.sql'])]);
  await refused([fileEntry('apps/control/src/a.ts','changed\n','not the base\n')]);
  await refused([fileEntry('apps/control/src/a.ts','\u0000binary\n',repository['apps/control/src/a.ts'])]);
  await refused([{...fileEntry('apps/control/src/z.ts','x\n'),after_base64:Buffer.from([0xff,0xfe]).toString('base64'),after_sha256:digest(Buffer.from([0xff,0xfe]))}]);
  await refused(Array.from({length:21},(_,index)=>fileEntry('apps/control/src/n'+index+'.ts','x\n')));
  await refused([fileEntry('apps/control/src/large.ts','x'.repeat(256*1024+1))]);
  expect(await f.db.sql`SELECT 1 FROM source_patches`).toHaveLength(0);
  // A new migration with the next number is allowed.
  const migration=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('packages/db/migrations/0002_next.sql','SELECT 2;\n')]))}) as {state:string};
  expect(migration.state).toBe('pending');
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:id}) as {id:string;state:string;files:{path:string;lines_added:number|null;lines_removed:number|null}[];root?:string};
  expect(proposed).toMatchObject({state:'pending',files:[{path:'apps/control/src/a.ts',lines_added:1,lines_removed:0},{path:'tests/integration/new.test.ts',lines_added:1,lines_removed:0}]});
  expect(proposed.root).toBeUndefined();
  expect(await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:id})).toMatchObject({id:proposed.id,replayed:true});
  expect(await f.db.sql`SELECT 1 FROM source_patches WHERE artifact_id=${id}`).toHaveLength(1);
  const stored=JSON.stringify([await f.db.sql`SELECT * FROM source_patches`,await f.db.sql`SELECT payload FROM events WHERE type LIKE 'source_dev.%'`]);
  expect(stored).not.toContain('export const c=3');expect(stored).not.toContain(valid.files[0]!.after_base64);
  expect((await service.agentAction(main,{action:'patches'}) as {items:{id:string}[]}).items.map(item=>item.id)).toContain(proposed.id);
  expect((await service.agentAction(authority(),{action:'patches'}) as {items:unknown[]}).items).toEqual([]);
  const detail=await service.detail(f.owner,proposed.id);
  expect(detail.diffs[0]).toMatchObject({live:'matches_base',afterText:'export const a=1;\nexport const c=3;\n'});expect(detail.diffs[0]!.diff).toContain('+export const c=3;');
 },120000);

 it('applies with backups and preserved modes, refuses rollback after later edits and restores byte-for-byte',async()=>{
  const context=await setup(),{service,root,verifier}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  await chmod(join(root,'apps/control/src/a.ts'),0o640);
  const after='export const a=10;\n';
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/a.ts',after,repository['apps/control/src/a.ts']),fileEntry('apps/control/src/nested/new.ts','export const n=1;\n')]))}) as {id:string;confirm:string};
  await expect(service.decide(f.owner,proposed.id,{decision:'approve',confirm:'0'.repeat(12)})).rejects.toMatchObject({status:422});
  const applied=await service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm});
  expect(applied).toMatchObject({state:'applied',decided_by:f.owner.id,skip_verification:false,result:{verification:{skipped:false,exitCode:0}}});expect(verifier.calls).toBe(1);
  expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe(after);expect((await stat(join(root,'apps/control/src/a.ts'))).mode&0o777).toBe(0o640);
  expect(await readFile(join(root,'apps/control/src/nested/new.ts'),'utf8')).toBe('export const n=1;\n');
  const backups=join(f.config.home,'source-dev','backups',proposed.id);
  expect((await stat(backups)).mode&0o777).toBe(0o700);expect((await stat(join(backups,'0.orig'))).mode&0o777).toBe(0o600);
  expect(await readFile(join(backups,'0.orig'),'utf8')).toBe(repository['apps/control/src/a.ts']);
  await expect(service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm})).rejects.toMatchObject({code:'stale_approval'});
  // Rollback only restores an untouched applied tree.
  await writeFile(join(root,'apps/control/src/a.ts'),'owner edit\n');
  await expect(service.rollback(f.owner,proposed.id,{confirm:proposed.confirm})).rejects.toMatchObject({code:'revision_conflict'});
  expect(await state(proposed.id)).toBe('applied');expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe('owner edit\n');
  await writeFile(join(root,'apps/control/src/a.ts'),after);
  expect(await service.rollback(f.owner,proposed.id,{confirm:proposed.confirm})).toMatchObject({state:'rolled_back',result:{rollback:{by:f.owner.id}}});
  expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe(repository['apps/control/src/a.ts']);
  await expect(lstat(join(root,'apps/control/src/nested'))).rejects.toMatchObject({code:'ENOENT'});
  expect((await f.db.sql`SELECT type FROM events WHERE type LIKE 'source_dev.patch_%' ORDER BY seq`).map(row=>row.type)).toEqual(['source_dev.patch_proposed','source_dev.patch_approved','source_dev.patch_applied','source_dev.patch_rollback_started','source_dev.patch_rolled_back']);
 },120000);

 it('never merges: a live change after review refuses the whole patch before any write',async()=>{
  const context=await setup(),{service,root}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/b.ts','export const b=20;\n',repository['apps/control/src/b.ts']),fileEntry('apps/control/src/a.ts','export const a=10;\n',repository['apps/control/src/a.ts'])]))}) as {id:string;confirm:string};
  await writeFile(join(root,'apps/control/src/a.ts'),'export const a=99;\n');
  const failed=await service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm});
  expect(failed).toMatchObject({state:'failed',result:{reason:'base_changed',conflicts:[{path:'apps/control/src/a.ts'}]}});
  expect(await readFile(join(root,'apps/control/src/b.ts'),'utf8')).toBe(repository['apps/control/src/b.ts']);
  expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe('export const a=99;\n');
  // A symlinked directory component is never written through.
  const next=await developed(context,main);
  await rm(join(root,'apps/control/src/a.ts'));await mkdir(join(f.root,'outside'));await symlink(join(f.root,'outside'),join(root,'apps/control/src/linked'));
  const linked=await service.agentAction(main,{action:'propose_patch',run_id:next.run_id,artifact_id:await artifact(next,patchOf(next.snapshot.base_manifest_hash,[fileEntry('apps/control/src/linked/x.ts','x\n')]))}) as {id:string;confirm:string};
  expect(await service.decide(f.owner,linked.id,{decision:'approve',confirm:linked.confirm})).toMatchObject({state:'failed',result:{reason:'base_changed'}});
  await expect(lstat(join(f.root,'outside','x.ts'))).rejects.toMatchObject({code:'ENOENT'});
 },120000);

 it('restores byte-for-byte when tsc fails and redacts the verification output',async()=>{
  const context=await setup(),{service,root,verifier}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  verifier.exitCode=2;verifier.output='<ROOT>/apps/control/src/a.ts(1,14): error TS2322 token sk-SYNTHETICTOKEN1234567890\n';
  const original=await readFile(join(root,'apps/control/src/a.ts'));
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/a.ts','export const a:number="x";\n',repository['apps/control/src/a.ts']),fileEntry('apps/control/src/created/c.ts','export {};\n')]))}) as {id:string;confirm:string};
  const result=await service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm});
  expect(result).toMatchObject({state:'rolled_back',result:{reason:'verification_failed',verification:{exitCode:2},restored:['apps/control/src/a.ts','apps/control/src/created/c.ts']}});
  expect(await readFile(join(root,'apps/control/src/a.ts'))).toEqual(original);
  await expect(lstat(join(root,'apps/control/src/created'))).rejects.toMatchObject({code:'ENOENT'});
  const tail=JSON.stringify(result.result);expect(tail).not.toContain(root);expect(tail).not.toContain('SYNTHETICTOKEN');expect(tail).toContain('<source>/apps/control/src/a.ts');
  await expect(lstat(join(f.config.home,'source-dev','journal',proposed.id+'.json'))).rejects.toMatchObject({code:'ENOENT'});
 },120000);

 it('refuses apply when tsc cannot run unless the owner explicitly skips verification',async()=>{
  const context=await setup(),{service,root,verifier}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  verifier.available=false;
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/a.ts','export const a=5;\n',repository['apps/control/src/a.ts'])]))}) as {id:string;confirm:string};
  await expect(service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm})).rejects.toMatchObject({code:'verification_unavailable'});
  expect(await state(proposed.id)).toBe('pending');expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe(repository['apps/control/src/a.ts']);
  await expect(service.decide(f.owner,proposed.id,{decision:'reject',confirm:proposed.confirm,skipVerification:true})).rejects.toMatchObject({status:422});
  expect(await service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm,skipVerification:true})).toMatchObject({state:'applied',skip_verification:true,result:{verification:{skipped:true}}});
  expect(verifier.calls).toBe(0);expect(await readFile(join(root,'apps/control/src/a.ts'),'utf8')).toBe('export const a=5;\n');
  // Rejection and expiry never touch files.
  const rejected=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/b.ts','export const b=7;\n',repository['apps/control/src/b.ts'])]))}) as {id:string;confirm:string};
  expect(await service.decide(f.owner,rejected.id,{decision:'reject',confirm:rejected.confirm})).toMatchObject({state:'rejected'});
  const expiring=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/b.ts','export const b=8;\n',repository['apps/control/src/b.ts'])]))}) as {id:string;confirm:string};
  await f.db.sql`UPDATE source_patches SET expires_at=now()-interval '1 second' WHERE id=${expiring.id}`;
  await expect(service.decide(f.owner,expiring.id,{decision:'approve',confirm:expiring.confirm,skipVerification:true})).rejects.toMatchObject({code:'stale_approval'});
  expect(await state(expiring.id)).toBe('expired');expect(await readFile(join(root,'apps/control/src/b.ts'),'utf8')).toBe(repository['apps/control/src/b.ts']);
 },120000);

 it('reports an interrupted apply as uncertain at startup and never replays or overwrites it',async()=>{
  const context=await setup(),{service,make,verifier}=context,main=authority(),child=await developed(context,main),base=child.snapshot.base_manifest_hash;
  const gate=Promise.withResolvers<void>();verifier.gate=gate.promise;
  const proposed=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/a.ts','export const a=11;\n',repository['apps/control/src/a.ts'])]))}) as {id:string;confirm:string};
  const applying=service.decide(f.owner,proposed.id,{decision:'approve',confirm:proposed.confirm});applying.catch(()=>{});
  await verifier.entered.promise;
  expect(verifier.calls).toBe(1);expect(await state(proposed.id)).toBe('approved');
  // A second apply is single-flight refused while one is in progress.
  const other=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/b.ts','export const b=9;\n',repository['apps/control/src/b.ts'])]))}) as {id:string;confirm:string};
  await expect(make().decide(f.owner,other.id,{decision:'approve',confirm:other.confirm})).rejects.toMatchObject({code:'source_dev_busy'});
  // Simulated restart while the journal says a write may have happened.
  await make().recover();
  expect(await f.db.sql`SELECT state,result FROM source_patches WHERE id=${proposed.id}`).toEqual([{state:'uncertain',result:expect.objectContaining({reason:'interrupted',possiblyWritten:['apps/control/src/a.ts'],backupsRetained:true})}]);
  gate.resolve();
  await expect(applying).rejects.toMatchObject({code:'operation_uncertain'});
  expect(await state(proposed.id)).toBe('uncertain');
  // Without a journal, no source write had started: the interrupted claim is reported as failed, not uncertain.
  await f.db.sql`UPDATE source_patches SET state='approved',decided_by=${f.owner.id},decided_at=now() WHERE id=${other.id}`;
  await make().recover();
  expect((await f.db.sql`SELECT state,result FROM source_patches WHERE id=${other.id}`)[0]).toMatchObject({state:'failed',result:{reason:'interrupted_before_write'}});
  // An unreadable journal is not proof that nothing was written: it stays uncertain, never failed or applied.
  const corrupt=await service.agentAction(main,{action:'propose_patch',run_id:child.run_id,artifact_id:await artifact(child,patchOf(base,[fileEntry('apps/control/src/b.ts','export const b=10;\n',repository['apps/control/src/b.ts'])]))}) as {id:string};
  await f.db.sql`UPDATE source_patches SET state='approved',decided_by=${f.owner.id},decided_at=now() WHERE id=${corrupt.id}`;
  await mkdir(join(f.config.home,'source-dev','journal'),{recursive:true});await writeFile(join(f.config.home,'source-dev','journal',corrupt.id+'.json'),'{not json');
  const dir=join(f.config.home,'source-dev','journal'),listing=async()=>(await import('node:fs/promises')).readdir(dir).catch(error=>'ERR '+(error as NodeJS.ErrnoException).code);
  const before=await listing();
  await make().recover();
  const row=(await f.db.sql`SELECT state,result FROM source_patches WHERE id=${corrupt.id}`)[0]!;
  // The diagnostic payload is printed only on failure: it distinguishes a missing journal file from a misclassified unreadable one.
  expect(row,JSON.stringify({corrupt:corrupt.id,journalDirBefore:before,journalDirAfter:await listing(),states:await f.db.sql`SELECT id,state FROM source_patches ORDER BY created_at`})).toMatchObject({state:'uncertain',result:{reason:'journal_unreadable',backupsRetained:true}});
 },120000);

 it('gates agent_os_source behind an explicit source:develop grant and denies agent credentials every owner route',async()=>{
  const context=await setup(),{service}=context,store=new PrivateStore(join(f.root,'standalone-private'));await store.initialize();
  const id=randomUUID(),label='Synthetic source connection';
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['agent:spawn','resources:read']});
  const authorization='Bearer '+await readStandaloneControlToken(store,id);
  const control=new StandaloneControlService(store,{db:f.db} as unknown as ShellService,{status:async()=>{throw new Error('No metrics expected');}},{source:(granted,input,signal)=>service.agentAction(granted,input,signal)});
  await expect(control.invoke(await control.authorize(authorization),{tool:'agent_os_source',input:{action:'status'}})).rejects.toMatchObject({code:'forbidden'});
  await setStandaloneControlCapabilities(store,{id,label,capabilities:['source:develop']});
  expect(await control.invoke(await control.authorize(authorization),{tool:'agent_os_source',input:{action:'status'}})).toMatchObject({enabled:false,root:{registered:false}});
  // Revocation between admission and commit refuses the spawn.
  await service.registerRoot(f.owner,{path:context.root});
  await expect(service.agentAction(authority(['source:develop'],id,async()=>{throw new AppError('forbidden','Synthetic revoked source',403);}),{action:'develop',task:'x',idempotency_key:'revoked',model_connection_id:context.connectionId,model:spec.id})).rejects.toMatchObject({code:'forbidden'});
  expect(await f.db.sql`SELECT 1 FROM source_dev_runs`).toHaveLength(0);
  // Neither the server contract nor the plugin parser accepts actor injection, approval or apply actions.
  for(const input of [{action:'status',actor:{kind:'main',id:'forged'}},{action:'approve',patch_id:randomUUID()},{action:'develop',task:'x',idempotency_key:'k',model:'m'},{action:'propose_patch',run_id:randomUUID()}]){
   expect(()=>parseSourceInput(input)).toThrow();await expect(control.invoke(await control.authorize(authorization),{tool:'agent_os_source',input})).rejects.toThrow();
  }
  const app=Fastify();
  try{
   const principals=new AgentPrincipalService(f.db,f.config.origin),auth=principals.wrapAuth(await createAuth(f.config,f.db));principals.install(app);
   app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
   registerSourceDevRoutes(app,{sourceDev:service,auth});await app.ready();
   for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:randomUUID()}]){
    const {token}=await principals.mint({actor,purpose:'tools'});
    for(const [method,url,payload] of [['GET','/api/source-dev/root',undefined],['PUT','/api/source-dev/root',{path:'/tmp'}],['DELETE','/api/source-dev/root',undefined],['GET','/api/source-dev/patches',undefined],['GET','/api/source-dev/patches/'+randomUUID(),undefined],['POST','/api/source-dev/patches/'+randomUUID()+'/decision',{decision:'approve',confirm:'a'.repeat(12)}],['POST','/api/source-dev/patches/'+randomUUID()+'/rollback',{confirm:'a'.repeat(12)}]] as const){
     const response=await app.inject({method,url,headers:{authorization:'Bearer '+token,...payload?{'content-type':'application/json'}:{}},...payload?{payload}:{}});
     expect(response.statusCode,method+' '+url).toBe(403);expect(response.json().error.code).toBe('agent_forbidden_account_scope');
    }
   }
  }finally{await app.close();}
  expect((await f.db.sql`SELECT value FROM settings WHERE key='source-dev:root'`)[0]!.value.path).toBe(context.root);
 },120000);
});

describe('in-sandbox source helper',()=>{
 let root:string;
 beforeEach(async()=>{root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-source-helper-')));});
 afterEach(async()=>{await rm(root,{recursive:true,force:true});});
 it('builds a patch the Control contract accepts and refuses exactly the paths the Control policy refuses',async()=>{
  const base=await tree(join(root,'base'),{...repository,'packages/db/migrations/0002_two.sql':'SELECT 2;\n'});
  const snapshot=await collectLibrarySnapshot(base,{exclude:sourceSnapshotExclusion});
  const snapshotDir=join(root,'profiles',snapshot.profileHash);await cp(base,snapshotDir,{recursive:true});
  const work=join(root,'work');await cp(base,work,{recursive:true});
  const run=(...args:string[])=>spawnSync(process.execPath,[helper,'patch','--snapshot',snapshotDir,'--work',work,'--out',join(root,'patch.json'),...args],{encoding:'utf8'});
  const candidates=['apps/control/src/new.ts','tests/integration/new.test.ts','scripts/tool.ts','infra/vz/runner.swift','README.md','CHANGELOG.md','package.json','apps/control/package.json','pnpm-lock.yaml','infra/agent.Dockerfile','infra/image-identities.json','infra/desktop/image-packages.json','infra/mem0/requirements.lock','infra/vz/vz-entitlements.plist','packages/db/migrations/0003_next.sql','packages/db/migrations/0004_skip.sql','vendor/x.tgz','docs/notes.md','tsconfig.json','apps/control/src/auth.json','apps/control/src/server.pem'];
  for(const path of candidates)await tree(work,{[path]:'// '+path+'\n'});
  await tree(work,{'.env':'x','node_modules/dep/index.js':'x','apps/.cache/x':'x'});
  const refused=run();expect(refused.status).toBe(2);
  const reported=new Set(refused.stderr.split('\n').filter(line=>line.startsWith('- ')).map(line=>line.slice(2).split(': ')[0]));
  const migrations=['0001_init.sql','0002_two.sql'];
  // Credential-like names are never snapshotted, so the helper ignores them instead of proposing them; every other refusal matches Control.
  const ignored=candidates.filter(path=>sourceSnapshotExclusion(path,{directory:false,size:0})!==undefined);
  expect(ignored).toEqual(['apps/control/src/auth.json','apps/control/src/server.pem']);expect(refused.stdout).toContain('apps/control/src/server.pem [credential]');
  expect([...reported].sort()).toEqual(candidates.filter(path=>!ignored.includes(path)&&sourcePatchPathProblem(path,'create',migrations)!==undefined).sort());
  for(const path of candidates.filter(path=>reported.has(path)))if(Object.hasOwn(repository,path))await cp(join(base,path),join(work,path));else await rm(join(work,path));
  await tree(work,{'apps/control/src/a.ts':'export const a=2;\n'});
  await rm(join(work,'README.md'));expect(run().stderr).toContain('README.md: deleted');await cp(join(base,'README.md'),join(work,'README.md'));
  const built=run('--summary','helper proof');expect(built.status,built.stderr).toBe(0);
  const patch=SourcePatch.parse(JSON.parse(await readFile(join(root,'patch.json'),'utf8')));
  expect(patch.base_manifest_hash).toBe(snapshot.profileHash);
  expect(patch.files.map(file=>[file.path,file.op]).sort()).toEqual([['CHANGELOG.md','create'],['apps/control/src/a.ts','modify'],['apps/control/src/new.ts','create'],['infra/vz/runner.swift','create'],['packages/db/migrations/0003_next.sql','create'],['scripts/tool.ts','create'],['tests/integration/new.test.ts','create']]);
  expect(patch.files.find(file=>file.path==='apps/control/src/a.ts')!.before_sha256).toBe(digest(repository['apps/control/src/a.ts']));
 });
});
