import Fastify,{type FastifyInstance} from 'fastify';
import {chmod,mkdir,mkdtemp,readFile,rm,utimes,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type Principal} from '@agent-os/contracts';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {UpgradeService,readProposal,registerUpgradeRoutes,upgradeDirectory,writeProposal} from '../../apps/control/src/upgrade.ts';
import type {UpgradeRuntime} from '../../apps/control/src/upgrade-core.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {runUpgrade} from '../../scripts/upgrade.ts';

const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
const read=(root:string,path:string)=>readFile(join(root,path),'utf8');
const owner:Principal={id:'owner',kind:'owner',permissions:[],prefixes:[]};

class Runtime implements UpgradeRuntime {
 calls:string[]=[];failing?:string;seenRunning?:()=>Promise<void>;
 private async call(name:string){this.calls.push(name);if(name==='stop')await this.seenRunning?.();if(this.failing===name&&!this.calls.slice(0,-1).includes('rolled'))throw new Error(name+' failed');}
 async backup(){await this.call('backup');return '/backups/test';}
 stop(){return this.call('stop');}
 verify(){return this.call('verify');}
 build(){return this.call('build');}
 start(){return this.call('start');}
 health(){return this.call('health');}
}

// A real service over real directories with the runner started in-process: the proposal on disk is what both sides read and write.
describe('AgentOS upgrade proposals, approval and the runner',()=>{
 let base:string,live:string,privateDir:string,workspace:string,service:UpgradeService,spawned:{args:string[];dir:string}[],time:number,runner:((args:string[],dir:string)=>void)|undefined;
 const config=()=>({privateDir,home:join(base,'home')}) as AppConfig;
 beforeEach(async()=>{
  base=await mkdtemp(join(tmpdir(),'aos-upgrade-svc-'));live=join(base,'live');privateDir=join(base,'private');workspace=join(base,'workspace');spawned=[];time=Date.parse('2026-12-08T00:00:00Z');runner=undefined;
  await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  await write(live,'apps/control/src/a.ts','export const a=1;\n');
  await write(live,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');
  await write(live,'README.md','# AgentOS\n');
  await write(live,'package.json','{"name":"agent-os"}\n');
  await write(live,'tsconfig.json','{}\n');
  await chmod(live,0o755);
  service=new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,now:()=>time,spawnRunner:(args,dir)=>{spawned.push({args,dir});runner?.(args,dir);}});
 },30000);
 afterEach(()=>rm(base,{recursive:true,force:true}));

 const copy=async()=>(await service.agentAction({action:'prepare'}) as {path:string}).path;
 /** Prepares the copy, changes a file in it and proposes the change as the agent would. */
 const propose=async(edit=async(path:string)=>{await write(path,'apps/control/src/a.ts','export const a=2;\n');})=>{const path=await copy();await edit(path);return service.agentAction({action:'propose',summary:'a를 2로 바꿉니다'}) as Promise<UpgradeProposal>;};

 it('lets the agent prepare a copy inside its workspace, see the plan and propose it, without touching the live tree',async()=>{
  const path=await copy();
  expect(path).toBe(join(workspace,'agentos-next'));
  expect(await service.agentAction({action:'plan'})).toMatchObject({files:[],problems:[],conflicts:[]});
  await write(path,'apps/control/src/a.ts','export const a=2;\n');
  expect(await service.agentAction({action:'plan'})).toMatchObject({files:[{path:'apps/control/src/a.ts',op:'modify',lines_added:1,lines_removed:1}]});
  const proposal=await service.agentAction({action:'propose',summary:'a를 2로 바꿉니다'}) as UpgradeProposal;
  expect(proposal).toMatchObject({state:'pending',proposer:'agent',summary:'a를 2로 바꿉니다',migrations:[],files:[{path:'apps/control/src/a.ts'}]});
  expect(proposal.confirm).toBe(proposal.manifestHash.slice(0,12));
  expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  const status=await service.status();
  expect(status).toMatchObject({busy:false,candidate:'agentos-next',items:[{id:proposal.id,state:'pending'}]});
  const detail=await service.detail(proposal.id);
  expect(detail.diffs[0]).toMatchObject({path:'apps/control/src/a.ts'});expect(detail.diffs[0]!.diff).toContain('+export const a=2;');
  // The proposal on disk carries metadata only, never the file contents.
  expect(await readFile(join(upgradeDirectory(privateDir,proposal.id),'proposal.json'),'utf8')).not.toContain('export const');
 });

 it('refuses a proposal that changes nothing, breaks the policy or conflicts with the running source',async()=>{
  const path=await copy();
  await expect(service.agentAction({action:'propose',summary:'x'})).rejects.toMatchObject({status:422});
  await write(path,'package.json','{"name":"agent-os","x":1}\n');
  await expect(service.agentAction({action:'propose',summary:'x'})).rejects.toThrow(/package\.json/);
  await write(path,'package.json','{"name":"agent-os"}\n');
  await write(path,'apps/control/src/a.ts','export const a=2;\n');
  await write(live,'apps/control/src/a.ts','export const a="live moved";\n');
  await expect(service.agentAction({action:'propose',summary:'x'})).rejects.toMatchObject({status:409});
  expect(await service.list()).toEqual([]);
 });

 it('replaces a proposal nobody has decided on with the newer one',async()=>{
  const first=await propose();
  await write(join(workspace,'agentos-next'),'apps/control/src/a.ts','export const a=3;\n');
  const second=await service.agentAction({action:'propose',summary:'a를 3으로'}) as UpgradeProposal;
  const items=await service.list();
  expect(items.find(item=>item.id===first.id)).toMatchObject({state:'rejected',result:{message:expect.stringContaining('대체')}});
  expect(items.find(item=>item.id===second.id)?.state).toBe('pending');
  await expect(service.approve(first.id,{confirm:first.confirm})).rejects.toMatchObject({status:409});
 });

 it('needs the exact confirmation of what was reviewed, and an explicit acceptance of database migrations',async()=>{
  const proposal=await propose(async path=>{await write(path,'apps/control/src/a.ts','export const a=2;\n');await write(path,'packages/db/migrations/0002_two.sql','CREATE TABLE two(id int);\n');});
  expect(proposal.migrations).toEqual(['0002_two.sql']);
  await expect(service.approve(proposal.id,{})).rejects.toMatchObject({status:422});
  await expect(service.approve(proposal.id,{confirm:'0'.repeat(12)})).rejects.toMatchObject({status:422});
  await expect(service.approve(proposal.id,{confirm:proposal.confirm})).rejects.toThrow(/마이그레이션/);
  expect(spawned).toEqual([]);
  const approved=await service.approve(proposal.id,{confirm:proposal.confirm,acceptMigrations:true});
  expect(approved.state).toBe('approved');
  expect(spawned).toEqual([{args:['run',proposal.id],dir:upgradeDirectory(privateDir,proposal.id)}]);
  expect((await service.status()).busy).toBe(true);
  await expect(service.approve(proposal.id,{confirm:proposal.confirm,acceptMigrations:true})).rejects.toMatchObject({status:409});
 });

 it('does not approve a second upgrade while one is running, and goes back to waiting if the runner cannot start',async()=>{
  const first=await propose();
  await service.approve(first.id,{confirm:first.confirm});
  const path=join(workspace,'agentos-next');
  await write(path,'apps/control/src/a.ts','export const a=5;\n');
  const second=await service.agentAction({action:'propose',summary:'둘째'}) as UpgradeProposal;
  await expect(service.approve(second.id,{confirm:second.confirm})).rejects.toMatchObject({status:409});
  // A runner that cannot be started must not leave the proposal looking busy.
  await writeProposal(upgradeDirectory(privateDir,first.id),{...await readProposal(upgradeDirectory(privateDir,first.id)),state:'failed',result:{message:'x',backup:null}});
  runner=()=>{throw new Error('spawn failed');};
  // The runner starts after the drain step in the background, so approving answers at once and the proposal then goes back.
  await service.approve(second.id,{confirm:second.confirm});
  for(let attempt=0;attempt<100&&(await service.list()).find(item=>item.id===second.id)?.state!=='pending';attempt++)await new Promise(resolve=>setTimeout(resolve,20));
  expect((await service.list()).find(item=>item.id===second.id)?.state).toBe('pending');
 });

 it('rejects a pending proposal, expires an abandoned one and reports a vanished runner as uncertain',async()=>{
  const rejected=await propose();
  expect(await service.reject(rejected.id)).toMatchObject({state:'rejected'});
  await expect(service.reject(rejected.id)).rejects.toMatchObject({status:409});
  await write(join(workspace,'agentos-next'),'apps/control/src/a.ts','export const a=4;\n');
  const old=await service.agentAction({action:'propose',summary:'오래됨'}) as UpgradeProposal;
  time+=25*60*60*1000;
  expect((await service.list()).find(item=>item.id===old.id)?.state).toBe('expired');
  await expect(service.approve(old.id,{confirm:old.confirm})).rejects.toMatchObject({status:409});
  await write(join(workspace,'agentos-next'),'apps/control/src/a.ts','export const a=6;\n');
  const stuck=await service.agentAction({action:'propose',summary:'멈춤'}) as UpgradeProposal;
  await service.approve(stuck.id,{confirm:stuck.confirm});
  const file=join(upgradeDirectory(privateDir,stuck.id),'proposal.json'),long=new Date(Date.now()-2*60*60*1000);
  await utimes(file,long,long);
  time=Date.now();
  expect((await service.list()).find(item=>item.id===stuck.id)).toMatchObject({state:'uncertain',result:{message:expect.stringContaining('recover')}});
 });

 describe('with the runner',()=>{
  const start=()=>{runner=(args,dir)=>{void runUpgrade(config(),args[1]!,args[0] as 'run'|'revert',current,live).catch(()=>undefined).finally(()=>done.resolve());};};
  let current:Runtime,done:PromiseWithResolvers<void>;
  beforeEach(()=>{current=new Runtime();done=Promise.withResolvers<void>();start();});
  const settle=async()=>{await done.promise;done=Promise.withResolvers<void>();};

  it('applies an approved upgrade, records every step and makes the live tree the next starting point',async()=>{
   const proposal=await propose();
   const states:string[]=[];
   current.seenRunning=async()=>{states.push((await readProposal(upgradeDirectory(privateDir,proposal.id))).state);};
   await service.approve(proposal.id,{confirm:proposal.confirm});
   await settle();
   const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
   expect(final).toMatchObject({state:'succeeded',result:{backup:'/backups/test'}});
   expect(states).toEqual(['running']);
   expect(final.steps.filter(step=>step.state==='ok').map(step=>step.name)).toEqual(['recheck','backup','stop','apply','verify','build','start','health']);
   expect(current.calls).toEqual(['backup','stop','verify','build','start','health']);
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=2;\n');
   expect((await service.status()).busy).toBe(false);
   // The agent can carry on from the new version without a conflict.
   expect(await service.agentAction({action:'plan'})).toMatchObject({files:[],conflicts:[]});
  });

  it('puts the old version back, and says so, when a check fails',async()=>{
   const proposal=await propose();
   current.failing='verify';
   await service.approve(proposal.id,{confirm:proposal.confirm});
   await settle();
   const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
   expect(final.state).toBe('rolled_back');
   expect(final.result?.message).toContain('verify failed');
   expect(final.steps.some(step=>step.name==='verify'&&step.state==='failed')).toBe(true);
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
  });

  it('reverts only the newest successful upgrade, and only while it is still the running version',async()=>{
   const proposal=await propose();
   await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
   await expect(service.revert(proposal.id,{confirm:'1'.repeat(12)})).rejects.toMatchObject({status:422});
   current=new Runtime();start();
   time+=3_600_000;
   const started=await service.revert(proposal.id,{confirm:proposal.confirm});
   // The progress screen measures a revert from when it was started, not from the original approval.
   expect(started.decidedAt).toBe(new Date(time).toISOString());expect(started.steps).toEqual([]);
   await settle();
   expect((await readProposal(upgradeDirectory(privateDir,proposal.id))).state).toBe('reverted');
   expect(current.calls).toEqual(['stop','build','start','health']);
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a=1;\n');
   await expect(service.revert(proposal.id,{confirm:proposal.confirm})).rejects.toMatchObject({status:409});
  });

  it('keeps a successful upgrade as it was when its revert is refused',async()=>{
   const proposal=await propose();
   await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
   await write(live,'apps/control/src/a.ts','export const a="changed later";\n');
   await service.revert(proposal.id,{confirm:proposal.confirm});await settle();
   const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
   expect(final.state).toBe('succeeded');
   expect(final.result?.message).toContain('아무것도 바꾸지 않았습니다');
   expect(await read(live,'apps/control/src/a.ts')).toBe('export const a="changed later";\n');
  });
 });
});

describe('upgrade routes',()=>{
 let app:FastifyInstance,base:string,calls:string[],principal:()=>Promise<Principal>;
 beforeEach(async()=>{
  calls=[];principal=async()=>owner;
  const fake={status:async()=>{calls.push('status');return {busy:false,candidate:null,items:[]};},approve:async()=>{calls.push('approve');return {};}} as unknown as UpgradeService;
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code}});
   throw error;
  });
  registerUpgradeRoutes(app,{upgrade:fake,auth:{ownerPrincipal:()=>principal(),requireOwnerMutation:()=>principal()}});
  base=await app.listen({host:'127.0.0.1',port:0});
 });
 afterEach(()=>app.close());
 it('serves only the signed-in owner, never an agent or a delegated principal, and never caches',async()=>{
  const ok=await fetch(base+'/api/upgrade');
  expect(ok.status).toBe(200);expect(ok.headers.get('cache-control')).toBe('no-store');
  principal=async()=>{throw new AppError('unauthorized','Owner sign-in required',401);};
  expect((await fetch(base+'/api/upgrade')).status).toBe(401);
  principal=async()=>({id:'agent',kind:'agent',permissions:[],prefixes:[]});
  expect((await fetch(base+'/api/upgrade')).status).toBe(403);
  principal=async()=>({...owner,delegated:true});
  expect((await fetch(base+'/api/upgrade/'+crypto.randomUUID()+'/approve',{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status).toBe(403);
  expect(calls).toEqual(['status']);
 });
});
