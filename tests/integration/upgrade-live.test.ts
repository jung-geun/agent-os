import Fastify,{type FastifyInstance} from 'fastify';
import staticFiles from '@fastify/static';
import {fork,type ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import {lstat,mkdir,mkdtemp,readdir,readFile,readlink,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {UpgradeProposal} from '@agent-os/contracts/upgrade';
import {UpgradeService,readProposal,registerUpgradeRoutes,upgradeDirectory} from '../../apps/control/src/upgrade.ts';
import type {UpgradeRuntime} from '../../apps/control/src/upgrade-core.ts';
import {classifyUpgrade} from '../../apps/control/src/upgrade-classify.ts';
import {buildShadow,type LiveUpgradeRuntime} from '../../apps/control/src/upgrade-live.ts';
import {hotRuntime,runUpgrade} from '../../scripts/upgrade.ts';
import type {AppConfig} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const write=async(root:string,path:string,text:string)=>{await mkdir(dirname(join(root,path)),{recursive:true});await writeFile(join(root,path),text);};
const read=(root:string,path:string)=>readFile(join(root,path),'utf8');
const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const workerSource=(version:string)=>`import {protocol} from './protocol.ts';
import {label} from './network.ts';
const version='${version}';
// One operation per process, like the real provider worker: it answers 'go' and exits.
process.on('message',(message:unknown)=>{if(message==='go')process.send?.(version+':'+protocol+':'+label,()=>process.exit(0));});
process.send?.('ready');
`;
const oldIndex='<!doctype html><title>old</title><script type="module" src="/assets/index-old.js"></script>';

/** A small tree shaped like AgentOS: the long-lived entries, a workspace package Control imports, the per-request worker, the web app. */
async function agentosTree(root:string){
 await write(root,'apps/control/src/main.ts',"import {a} from './a.ts';\nimport type {UpgradeState} from '@agent-os/contracts/upgrade';\nimport {ProviderCatalogRuntime} from '@agent-os/providers';\nconst ids=new URL('../../../infra/ids.json',import.meta.url);\nconst web=new URL('../../web/dist/',import.meta.url);\nexport const main:[number,UpgradeState|null,unknown,URL,URL]=[a,null,ProviderCatalogRuntime,ids,web];\n");
 await write(root,'apps/control/src/a.ts','export const a:number=1;\n');
 await write(root,'scripts/agent-os.ts',"import {main} from '../apps/control/src/main.ts';\nexport const cli=main;\n");
 await write(root,'scripts/unused.ts','export const unused=1;\n');
 for(const name of ['contracts','providers'])await write(root,'packages/'+name+'/package.json',JSON.stringify({name:'@agent-os/'+name,private:true,type:'module',exports:{'.':'./src/index.ts','./*':'./src/*.ts'}}));
 await write(root,'packages/contracts/src/index.ts','export const contracts=1;\n');
 await write(root,'packages/contracts/src/upgrade.ts',"export type UpgradeState='pending'|'done';\n");
 await write(root,'packages/providers/src/index.ts',"import {protocol} from './protocol.ts';\nexport class ProviderCatalogRuntime{worker=new URL('./worker.ts',import.meta.url);protocol=protocol;}\n");
 await write(root,'packages/providers/src/protocol.ts',"export const protocol='p1';\n");
 await write(root,'packages/providers/src/network.ts',"export const label:string='net';\n");
 await write(root,'packages/providers/src/worker.ts',workerSource('v1'));
 await write(root,'packages/db/migrations/0001_init.sql','CREATE TABLE one(id int);\n');
 await write(root,'apps/web/src/app.tsx',"import type {UpgradeState} from '@agent-os/contracts/upgrade';\nexport const state:UpgradeState='pending';\n");
 await write(root,'apps/web/index.html','<!doctype html><script type="module" src="/src/app.tsx"></script>');
 await write(root,'apps/web/dist/index.html',oldIndex);
 await write(root,'apps/web/dist/assets/index-old.js','console.log("old");\n');
 await write(root,'apps/web/dist/icon.svg','<svg/>');
 await write(root,'infra/ids.json','{}\n');
 await write(root,'README.md','# AgentOS\n');
 await write(root,'tests/integration/x.test.ts','// test\n');
 await write(root,'package.json','{"name":"agent-os"}\n');
 await write(root,'tsconfig.json',JSON.stringify({compilerOptions:{target:'ES2022',module:'NodeNext',moduleResolution:'NodeNext',strict:true,noEmit:true,allowImportingTsExtensions:true,types:[],skipLibCheck:true,jsx:'react-jsx'},include:['apps/web/**/*.tsx','packages/contracts/**/*.ts']}));
 // Workspace links exactly as pnpm makes them.
 await mkdir(join(root,'node_modules/@agent-os'),{recursive:true});
 for(const name of ['contracts','providers'])await symlink('../../packages/'+name,join(root,'node_modules/@agent-os/'+name));
}
const change=(path:string,op:'create'|'modify'|'delete'='modify')=>({path,op});

describe('live upgrades: which changes need a restart',()=>{
 let base:string,live:string,stage:string;
 beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-live-classify-'));live=join(base,'live');stage=join(base,'stage');await agentosTree(live);});
 afterEach(()=>rm(base,{recursive:true,force:true}));
 const classify=async(files:{path:string;op:'create'|'modify'|'delete'}[],options:{enabled?:boolean}={})=>{
  for(const file of files)if(file.op!=='delete')await write(stage,file.path,file.path.endsWith('.ts')||file.path.endsWith('.tsx')?(await read(live,file.path).catch(()=>''))+'\n// changed\n':'changed\n');
  return classifyUpgrade({live,stage,files,...options});
 };

 it('applies a web-only change without a restart and says the downtime is zero',async()=>{
  const result=await classify([change('apps/web/src/app.tsx'),change('apps/web/index.html')]);
  expect(result).toMatchObject({mode:'web',downtimeSeconds:0});
  expect(result.reasons[0]).toContain('웹 화면 2개');
 });
 it('restarts when the web app and a package Control imports change together',async()=>{
  const result=await classify([change('apps/web/src/app.tsx'),change('packages/contracts/src/upgrade.ts')],{});
  expect(result.mode).toBe('restart');
  expect(result.downtimeSeconds).toBeGreaterThan(0);
  expect(result.reasons.join('\n')).toContain('packages/contracts/src/upgrade.ts');
  expect(result.files.find(file=>file.path==='apps/web/src/app.tsx')?.reload).toBe('web');
 });
 it('reloads only the worker for code that only the per-request worker loads, but restarts for code Control shares with it',async()=>{
  expect((await classify([change('packages/providers/src/worker.ts')])).mode).toBe('worker');
  expect((await classify([change('packages/providers/src/network.ts')])).mode).toBe('worker');
  expect((await classify([change('packages/providers/src/protocol.ts')])).mode).toBe('restart');
  expect((await classify([change('packages/providers/src/index.ts')])).mode).toBe('restart');
 });
 it('follows a new file the new worker imports, and a web change next to a worker change stays live',async()=>{
  await write(stage,'packages/providers/src/extra.ts','export const extra=1;\n');
  await write(stage,'packages/providers/src/worker.ts',"import {extra} from './extra.ts';\n"+workerSource('v2'));
  expect((await classifyUpgrade({live,stage,files:[change('packages/providers/src/worker.ts'),change('packages/providers/src/extra.ts','create')]})).mode).toBe('worker');
  expect((await classify([change('apps/web/src/app.tsx'),change('packages/providers/src/network.ts')])).mode).toBe('web');
 });
 it('needs nothing for documentation and tests',async()=>{
  expect(await classify([change('README.md'),change('tests/integration/x.test.ts')])).toMatchObject({mode:'none',downtimeSeconds:0});
 });
 it('restarts for Control code, data files Control reads, unknown files, migrations, a tree it does not recognise, or when switched off',async()=>{
  expect((await classify([change('apps/control/src/a.ts')])).mode).toBe('restart');
  expect((await classify([change('infra/ids.json')])).mode).toBe('restart');
  expect((await classify([change('scripts/unused.ts')])).reasons[0]).toContain('확신할 수 없어');
  expect((await classify([change('packages/db/migrations/0002_two.sql','create')])).reasons[0]).toContain('마이그레이션');
  expect((await classify([change('apps/web/src/app.tsx')],{enabled:false})).mode).toBe('restart');
  await rm(join(live,'scripts/agent-os.ts'));
  expect((await classify([change('apps/web/src/app.tsx')])).reasons[0]).toContain('진입점');
 });
});

describe('live upgrades: the shadow tree is checked with its own packages',()=>{
 let base:string,live:string,stage:string,shadow:string;
 beforeEach(async()=>{base=await mkdtemp(join(tmpdir(),'aos-live-shadow-'));live=join(base,'live');stage=join(base,'stage');shadow=join(base,'shadow');await agentosTree(live);});
 afterEach(()=>rm(base,{recursive:true,force:true}));
 it('type-checks the upgraded sources, resolving @agent-os/* to the shadow copy, and leaves live untouched',async()=>{
  const verify=hotRuntime({controlPort:1,databasePath:join(base,'none.db')} as AppConfig).verify;
  await verify(live);
  // The web app now uses a state the contracts in the shadow do not have: only a check that reads the shadow's packages fails.
  await write(stage,'apps/web/src/app.tsx',"import type {UpgradeState} from '@agent-os/contracts/upgrade';\nexport const state:UpgradeState='archived';\n");
  await buildShadow(live,shadow,stage,[{path:'apps/web/src/app.tsx',op:'modify',before_sha256:null,after_sha256:null,after_bytes:0,mode:0o644,lines_added:null,lines_removed:null}]);
  expect(await readlink(join(shadow,'node_modules/@agent-os/contracts'))).toBe('../../packages/contracts');
  await expect(verify(shadow)).rejects.toThrow(/타입 검사 실패[\s\S]*archived/);
  await write(stage,'packages/contracts/src/upgrade.ts',"export type UpgradeState='pending'|'done'|'archived';\n");
  await buildShadow(live,shadow,stage,['apps/web/src/app.tsx','packages/contracts/src/upgrade.ts'].map(path=>({path,op:'modify' as const,before_sha256:null,after_sha256:null,after_bytes:0,mode:0o644,lines_added:null,lines_removed:null})));
  await verify(shadow);
  expect(await read(live,'packages/contracts/src/upgrade.ts')).toBe("export type UpgradeState='pending'|'done';\n");
 },60_000);
});

/** Full-restart runtime that must never be used by a live upgrade. */
class NoRestart implements UpgradeRuntime {
 calls:string[]=[];
 private call(name:string){this.calls.push(name);return Promise.reject(new Error('the full restart path ran: '+name));}
 backup(){return this.call('backup') as Promise<string>;}
 stop(){return this.call('stop');}verify(){return this.call('verify');}build(){return this.call('build');}start(){return this.call('start');}health(){return this.call('health');}
}

describe('live upgrades end to end: a fake install served by a real Fastify the way main.ts serves the web app',()=>{
 let f:IntegrationFixture,base:string,live:string,privateDir:string,workspace:string,app:FastifyInstance,service:UpgradeService,port:number;
 let hot:LiveUpgradeRuntime,calls:string[],drains:number,done:PromiseWithResolvers<void>,full:NoRestart;
 const config=()=>({...f.config,privateDir,controlPort:port}) as AppConfig;
 const get=async(path:string)=>{const response=await fetch('http://127.0.0.1:'+port+path);return {status:response.status,type:response.headers.get('content-type')??'',body:await response.text()};};
 /** What a build of the given app.tsx produces: an index that names a content-hashed entry script. */
 const fakeBuild=async(root:string,outDir:string)=>{
  calls.push('buildWeb');
  const tag=sha(await read(root,'apps/web/src/app.tsx')).slice(0,8);
  await write(outDir,'index.html','<!doctype html><title>'+tag+'</title><script type="module" src="/assets/index-'+tag+'.js"></script>');
  await write(outDir,'assets/index-'+tag+'.js','console.log("'+tag+'");\n');
  await write(outDir,'icon.svg','<svg/>');
 };
 beforeEach(async()=>{
  f=await integrationFixture();
  base=await mkdtemp(join(tmpdir(),'aos-live-e2e-'));live=join(base,'live');privateDir=join(base,'private');workspace=join(base,'workspace');
  await agentosTree(live);await mkdir(privateDir,{recursive:true});await mkdir(workspace,{recursive:true});
  calls=[];drains=0;done=Promise.withResolvers<void>();full=new NoRestart();
  service=new UpgradeService({liveRoot:live,privateDir,workspaceRoot:workspace,spawnRunner:(args)=>{void runUpgrade(config(),args[1]!,args[0] as 'run'|'revert',full,live,hot).catch(()=>undefined).finally(()=>done.resolve());}});
  service.restartHooks={drain:async()=>{drains+=1;return 'drained';},cancel:async()=>undefined};
  app=Fastify();
  registerUpgradeRoutes(app,{upgrade:service,auth:{ownerPrincipal:async()=>{throw new Error('no');},requireOwnerMutation:async()=>{throw new Error('no');}}});
  app.get('/health/ready',async()=>({ready:true}));
  await app.register(staticFiles,{root:join(live,'apps/web/dist/'),prefix:'/',wildcard:false});
  app.setNotFoundHandler(async(request,reply)=>request.url.startsWith('/api/')?reply.code(404).send({error:'not_found'}):reply.sendFile('index.html'));
  await app.listen({host:'127.0.0.1',port:0});
  port=(app.server.address() as {port:number}).port;
  const real=hotRuntime(config());
  hot={verify:async root=>{calls.push('verify:'+(await read(root,'apps/web/src/app.tsx')).includes('done'));},buildWeb:fakeBuild,health:async()=>{calls.push('health');await real.health();},probeWeb:async expected=>{calls.push('probe');await real.probeWeb(expected);},notify:async event=>{calls.push('notify');await real.notify(event);}};
 },60_000);
 afterEach(async()=>{await app?.close();await f?.close();await rm(base,{recursive:true,force:true});},60_000);
 const settle=async()=>{await done.promise;done=Promise.withResolvers<void>();};
 const proposeWeb=async(text="import type {UpgradeState} from '@agent-os/contracts/upgrade';\nexport const state:UpgradeState='done';\n")=>{
  const {path}=await service.agentAction({action:'prepare'}) as {path:string};
  await write(path,'apps/web/src/app.tsx',text);
  expect(await service.agentAction({action:'plan'})).toMatchObject({reload:{mode:'web',downtimeSeconds:0}});
  return service.agentAction({action:'propose',summary:'웹 화면 수정'}) as Promise<UpgradeProposal>;
 };

 it('builds the new bundle aside, swaps it in without stopping anything, serves its new assets and keeps the old ones for open pages',async()=>{
  expect((await get('/')).body).toBe(oldIndex);
  const proposal=await proposeWeb();
  expect(proposal.reload).toMatchObject({mode:'web',downtimeSeconds:0});
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('succeeded');
  expect(final.result?.message).toContain('Control은 다시 시작하지 않았고');
  expect(final.steps.filter(step=>step.state==='ok').map(step=>step.name)).toEqual(['recheck','backup','verify','build','apply','health']);
  expect(final.steps.some(step=>step.name==='drain'||step.name==='stop'||step.name==='start')).toBe(false);
  expect(drains).toBe(0);expect(full.calls).toEqual([]);
  expect(calls).toEqual(['verify:true','buildWeb','health','probe','notify']);
  // dist is now a link to the new build; the original folder was kept as the first build.
  const target=await readlink(join(live,'apps/web/dist'));
  expect(target).toMatch(/^\.web-builds\/\d{8}T\d{6}Z-[0-9a-f]{8}$/);
  const builds=(await readdir(join(live,'apps/web/.web-builds'))).sort();
  expect(builds.some(name=>name.startsWith('initial-'))).toBe(true);
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'done'");
  // The same running server: the new index, its new entry script through the fallback (no route existed for it), the old asset kept.
  const page=await get('/'),entry=/src="(\/assets\/index-[0-9a-f]{8}\.js)"/.exec(page.body)?.[1];
  expect(page.body).not.toBe(oldIndex);expect(entry).toBeTruthy();
  expect(await get(entry!)).toMatchObject({status:200,type:expect.stringContaining('javascript')});
  expect(await get('/assets/index-old.js')).toMatchObject({status:200,type:expect.stringContaining('javascript'),body:'console.log("old");\n'});
  // Unknown paths still get the app shell, API paths stay API answers, hidden files are never served.
  expect((await get('/settings')).body).toBe(page.body);
  expect((await get('/api/nothing')).status).toBe(404);
  expect((await get('/.agentos-build.json')).body).toBe(page.body);
  // Open pages hear about it through an owner event.
  const events=await f.db.sql`SELECT type,payload FROM events WHERE type='upgrade.live_applied'`;
  expect(events).toHaveLength(1);expect(events[0]!.payload).toMatchObject({upgradeId:proposal.id,mode:'web',kind:'applied'});

  // The revert is live too: the previous bundle (still intact) is switched back in, the sources come back.
  await service.revert(proposal.id,{confirm:proposal.confirm});await settle();
  const reverted=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(reverted.state).toBe('reverted');
  expect(drains).toBe(0);expect(full.calls).toEqual([]);
  expect(await readlink(join(live,'apps/web/dist'))).toMatch(/^\.web-builds\/initial-/);
  expect((await get('/')).body).toBe(oldIndex);
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'pending'");
  expect((await f.db.sql`SELECT payload FROM events WHERE type='upgrade.live_applied' ORDER BY seq`).map(row=>(row.payload as {kind:string}).kind)).toEqual(['applied','reverted']);
 },60_000);

 it('changes nothing when the build fails',async()=>{
  hot.buildWeb=async()=>{throw new Error('vite exploded');};
  const proposal=await proposeWeb();
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('failed');
  expect(final.result?.message).toContain('아무것도 바꾸지 않았습니다');
  expect((await lstat(join(live,'apps/web/dist'))).isDirectory()).toBe(true);
  expect(await readdir(join(live,'apps/web/.web-builds')).catch(()=>[])).toEqual([]);
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'pending'");
  expect((await get('/')).body).toBe(oldIndex);
  expect(full.calls).toEqual([]);
 },60_000);

 it('puts the previous bundle and files back, without a restart, when the running Control does not serve the new bundle',async()=>{
  hot.probeWeb=async()=>{calls.push('probe');throw new Error('entry served as HTML');};
  const proposal=await proposeWeb();
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('rolled_back');
  expect(final.result?.message).toContain('재시작 없음');
  expect(final.steps.find(step=>step.name==='rollback'&&step.state==='ok')).toBeTruthy();
  expect((await get('/')).body).toBe(oldIndex);
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'pending'");
  const builds=await readdir(join(live,'apps/web/.web-builds'));
  expect(builds.every(name=>name.startsWith('initial-'))).toBe(true);
  expect(full.calls).toEqual([]);expect(calls).not.toContain('notify');
 },60_000);

 it('rolls back on its own when the running Control cannot serve a swapped bundle (a Control from before live upgrades)',async()=>{
  // The same server, minus the fallback for files it had no route for at start-up.
  await app.close();
  app=Fastify();
  app.get('/health/ready',async()=>({ready:true}));
  await app.register(staticFiles,{root:join(live,'apps/web/dist/'),prefix:'/',wildcard:false});
  app.setNotFoundHandler(async(_request,reply)=>reply.sendFile('index.html'));
  await app.listen({host:'127.0.0.1',port:0});
  port=(app.server.address() as {port:number}).port;
  const real=hotRuntime(config());
  hot={...hot,health:real.health,probeWeb:real.probeWeb,notify:async()=>{calls.push('notify');}};
  const proposal=await proposeWeb();
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('rolled_back');
  expect(final.result?.message).toContain('스크립트로 제공하지 않습니다');
  expect((await get('/')).body).toBe(oldIndex);
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'pending'");
  expect(calls).not.toContain('notify');
 },60_000);

 it('runs nothing when the answer changed since the owner approved "no restart"',async()=>{
  const proposal=await proposeWeb();
  const previous=process.env.AGENTOS_LIVE_UPGRADE;process.env.AGENTOS_LIVE_UPGRADE='off';
  try{await service.approve(proposal.id,{confirm:proposal.confirm});await settle();}
  finally{if(previous===undefined)delete process.env.AGENTOS_LIVE_UPGRADE;else process.env.AGENTOS_LIVE_UPGRADE=previous;}
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('failed');
  expect(final.result?.message).toContain('web → restart');
  expect(await read(live,'apps/web/src/app.tsx')).toContain("'pending'");
  expect(full.calls).toEqual([]);expect(calls).toEqual([]);
 },60_000);

 it('still drains the agent\'s work before a full restart',async()=>{
  const {path}=await service.agentAction({action:'prepare'}) as {path:string};
  await write(path,'apps/control/src/a.ts','export const a:number=2;\n');
  const proposal=await service.agentAction({action:'propose',summary:'Control 수정'}) as UpgradeProposal;
  expect(proposal.reload?.mode).toBe('restart');
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  expect(drains).toBe(1);
  expect(full.calls[0]).toBe('backup');
 },60_000);

 it('reloads the provider worker without a restart: a request in flight finishes on the old code, the next one runs the new',async()=>{
  const forkWorker=async()=>{
   const child:ChildProcess=fork(join(live,'packages/providers/src/worker.ts'),[],{execArgv:['--experimental-transform-types','--disable-warning=ExperimentalWarning'],stdio:['ignore','ignore','ignore','ipc']});
   const ready=Promise.withResolvers<void>(),answer=Promise.withResolvers<string>();
   child.on('message',message=>{if(message==='ready')ready.resolve();else answer.resolve(String(message));});
   child.once('exit',()=>ready.reject(new Error('worker exited')));
   await ready.promise;
   return {answer:()=>{child.send('go');return answer.promise;}};
  };
  const inFlight=await forkWorker();
  const {path}=await service.agentAction({action:'prepare'}) as {path:string};
  await write(path,'packages/providers/src/worker.ts',workerSource('v2'));
  const proposal=await service.agentAction({action:'propose',summary:'워커 수정'}) as UpgradeProposal;
  expect(proposal.reload).toMatchObject({mode:'worker',downtimeSeconds:0});
  hot.verify=async root=>{calls.push('verify:'+(await read(root,'packages/providers/src/worker.ts')).includes("'v2'"));};
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('succeeded');
  expect(final.steps.filter(step=>step.state==='ok').map(step=>step.name)).toEqual(['recheck','backup','verify','apply','health']);
  expect(calls).toEqual(['verify:true','health','notify']);
  expect(drains).toBe(0);expect(full.calls).toEqual([]);
  expect((await lstat(join(live,'apps/web/dist'))).isDirectory()).toBe(true);
  const next=await forkWorker();
  expect(await next.answer()).toBe('v2:p1:net');
  expect(await inFlight.answer()).toBe('v1:p1:net');
  // Its revert is live as well.
  await service.revert(proposal.id,{confirm:proposal.confirm});await settle();
  expect((await readProposal(upgradeDirectory(privateDir,proposal.id))).state).toBe('reverted');
  expect(await (await forkWorker()).answer()).toBe('v1:p1:net');
  expect(full.calls).toEqual([]);
 },60_000);

 it('applies documentation without type checks or restarts',async()=>{
  const {path}=await service.agentAction({action:'prepare'}) as {path:string};
  await write(path,'README.md','# AgentOS 2\n');
  const proposal=await service.agentAction({action:'propose',summary:'문서'}) as UpgradeProposal;
  expect(proposal.reload?.mode).toBe('none');
  await service.approve(proposal.id,{confirm:proposal.confirm});await settle();
  const final=await readProposal(upgradeDirectory(privateDir,proposal.id));
  expect(final.state).toBe('succeeded');
  expect(final.steps.find(step=>step.name==='verify')?.state).toBe('skipped');
  expect(await read(live,'README.md')).toBe('# AgentOS 2\n');
  expect(calls).toEqual(['health','notify']);expect(full.calls).toEqual([]);
 },60_000);
});
