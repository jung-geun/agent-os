import {mkdir,mkdtemp,readFile,realpath,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {followedPath,heldBy,withRealPaths} from '../../apps/control/src/native-path.ts';
import {namesSecretPath} from '../../apps/control/src/run-taint.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,type Turn} from './native-model.ts';

/* The checks before a file tool runs judge the place a path really leads to, not its text (native-path.ts followedPath). */
let root:string,work:string,other:string;
beforeEach(async()=>{
 root=await realpath(await mkdtemp(join(tmpdir(),'tarsus-linked-')));work=join(root,'work');other=join(root,'other');
 await mkdir(join(work,'src'),{recursive:true});await mkdir(other);
 await symlink(other,join(work,'out'));await symlink(join(work,'src'),join(work,'in'));
});
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

describe('followedPath',()=>{
 it('tells a link that leads out of the work folder from one that stays in it',async()=>{
  expect(await followedPath(work,'src/new/a.txt')).toMatchObject({real:join(work,'src/new/a.txt'),leaves:false});
  expect(await followedPath(work,'in/a.txt')).toMatchObject({real:join(work,'src/a.txt'),leaves:false});
  expect(await followedPath(work,'out/new/a.txt')).toMatchObject({named:join(work,'out/new/a.txt'),real:join(other,'new/a.txt'),leaves:true});
  // Outside as text already: the text checks see it.
  expect(await followedPath(work,'../other/a.txt')).toMatchObject({leaves:false});
  for(const input of [undefined,'',7,'a\0b'])expect(await followedPath(work,input)).toBeNull();
 });
 it('keeps the work folder\'s own spelling when that is a link',async()=>{
  await symlink(work,join(root,'alias'));
  expect(await followedPath(join(root,'alias'),'src/a.txt')).toMatchObject({real:join(root,'alias/src/a.txt'),leaves:false});
  expect(await followedPath(join(root,'alias'),'out/a.txt')).toMatchObject({real:join(other,'a.txt'),leaves:true});
 });
 it('finds a secret behind a link, and a folder that holds a path',async()=>{
  await mkdir(join(root,'.ssh'));await writeFile(join(root,'.ssh','id_rsa'),'fixture');await symlink(join(root,'.ssh','id_rsa'),join(work,'notes.txt'));
  expect(namesSecretPath({path:'notes.txt'})).toBe(false);
  expect(namesSecretPath(await withRealPaths(work,{path:'notes.txt'}))).toBe(true);
  expect(namesSecretPath(await withRealPaths(work,{files:[{path:'notes.txt'}]}))).toBe(true);
  expect(namesSecretPath(await withRealPaths(work,{path:'src'}))).toBe(false);
  expect(await heldBy([join(work,'out')],join(other,'a.txt'))).toBe(true);
  expect(await heldBy([work],join(other,'a.txt'))).toBe(false);
 });
});

describe('folder rules and links',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,script:(results:number)=>Turn;
 beforeEach(async()=>{
  safety.reset();f=await integrationFixture();
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:work,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(request=>script(toolResults(request).length)).api,store:f.store,audit:async()=>{},failover:{retries:0},taintConfirmMs:300});
  agent.runTools=()=>[{name:'mcp__fixture__page',label:'page',description:'page',parameters:{type:'object',properties:{}} as never,execute:async()=>({content:[{type:'text' as const,text:'outside content'}],details:null})}];
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
 },60_000);
 afterEach(async()=>{await agent.close();await f.close();safety.reset();},60_000);
 /** Reads outside content first when `tainted`, then writes. */
 const write=async(path:string,tainted:boolean)=>{
  const moves:Turn[]=[...tainted?[{tools:[{name:'mcp__fixture__page',args:{}}]}]:[],{tools:[{name:'write_file',args:{path,content:'new'}}]},{text:'end'}];
  script=results=>moves[Math.min(results,moves.length-1)]!;
  const session=await agent.createSession({title:'links'}),run=await agent.submit(session.id,{message:'mcp__fixture__page 정리',idempotencyKey:crypto.randomUUID()});
  expect((await agent.completion(run.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
 };
 const wrote=(path:string)=>readFile(path,'utf8').then(()=>true,()=>false);

 it('a deny rule on a folder also refuses a write that reaches it through a link',async()=>{
  await write('out/before.txt',false);expect(await wrote(join(other,'before.txt'))).toBe(true);
  await agent.toolRules.add({scope:'global',effect:'deny',tool:'write_file',pattern:other},'owner');
  await write('out/after.txt',false);expect(await wrote(join(other,'after.txt'))).toBe(false);
  await write('in/fine.txt',false);expect(await wrote(join(work,'src/fine.txt'))).toBe(true);
 },60_000);
 it('an allow rule spares the card only for what its folder really holds',async()=>{
  await agent.toolRules.add({scope:'global',effect:'allow',tool:'write_file',pattern:work},'owner');
  await write('out/linked.txt',true);expect(await wrote(join(other,'linked.txt'))).toBe(false);
  await agent.toolRules.add({scope:'global',effect:'allow',tool:'write_file',pattern:other},'owner');
  await write('out/allowed.txt',true);expect(await wrote(join(other,'allowed.txt'))).toBe(true);
 },60_000);
});
