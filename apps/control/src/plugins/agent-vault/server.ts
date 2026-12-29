import {WorkJournalUpkeep} from '../../work-journal-housekeeping.ts';
import {join} from 'node:path';
import type {FastifyRequest} from 'fastify';
import {AppError} from '@agent-os/contracts';
import {definePlugin,type PluginContext} from '../../plugin-host.ts';
import type {MemoryFacade} from '../../memory-facade.ts';
import {AgentVault,findVaultBundle,type NativeMemory} from '../../native-memory.ts';
import {AgentVaultService} from '../../agent-vault-service.ts';
import {AgentVaultTools} from '../../agent-vault-tools.ts';
import {withAutoLinks} from '../../agent-vault-linker.ts';
import {AgentVaultDream} from '../../agent-vault-dream.ts';
import {memoryTools} from '../../native-agent-tools.ts';
import {AgentVaultUpdater,type PausableVault} from '../../agent-vault-updater.ts';
import {AgentVaultMaintenance} from '../../agent-vault-maintenance.ts';
import {isLeaderProcess} from '../../control-generation.ts';
import {AgentVaultUpdateRequest} from '@agent-os/contracts/agent-vault-update';
import type {Principal} from '@agent-os/contracts';
import {agentVaultPluginDeps,setAgentVaultHandles,type AgentVaultPaths,type AgentVaultPluginDeps} from './deps.ts';

/*
 * Agent Vault as a plugin (docs/plugins.md §8.3, work unit W8). Nothing moves: the vault client, service, graph, linker, uploads, dream
 * and tools are the existing modules, imported and wired here the way main.ts wires them today. This entry
 *  - builds AgentVault (when its bundle is on this machine) and AgentVaultService, and serves the old /api/agent-vault/* routes
 *    (manifest legacyRoutes: same paths, same bodyLimits, agent policy deny);
 *  - starts the daily memory tidying (AgentVaultDream, its own timer) and its owner routes;
 *  - hands the vault to the core memory facade (service `agent.memory-provider`), so the native agent, the activity journal and the
 *    session recall keep using one NativeMemory; switching the plugin off withdraws it and the facade falls back;
 *  - adds the agent tools memory_search / memory_remember / vault_read over that facade (deps.registerTools=false when the core builds
 *    them itself);
 *  - publishes the live objects (agentVaultHandles) for the core pieces that still hold the vault (migration, sandbox agents).
 * The dream.enabled / dream.hour settings stay with agent-vault-dream.ts (its own settings file) and the existing catalog rows.
 */
const noStore=(reply:{header(name:string,value:string):unknown})=>{reply.header('cache-control','no-store');};

export default definePlugin({
 async activate(ctx:PluginContext){
  const deps=agentVaultPluginDeps();
  if(!deps)throw new Error('Agent Vault 플러그인 설정(configureAgentVaultPlugin)이 아직 없습니다. Control 시작 코드가 플러그인을 시작하기 전에 불러야 합니다.');
  const facade=ctx.service<MemoryFacade>('agent.memory-provider');
  const paths=(bundle:string):AgentVaultPaths=>({bundle,vaultPath:join(deps.home,'native-agent','vault'),homePath:join(deps.home,'native-agent','vault-home')});
  const bundle=deps.createVault?'(injected)':await findVaultBundle([...deps.bundleCandidates??[],join(deps.home,'tools','agent-vault'),join(deps.userHome,'.agents','skills','agent-vault')].filter(Boolean));
  const vault=bundle?(deps.createVault?deps.createVault(paths(bundle)):new AgentVault(paths(bundle))):undefined;
  if(vault)ctx.onClose(async()=>{await vault.close();});
  const service=new AgentVaultService(vault,{legacy:deps.legacy,uploads:{stagingDir:join(deps.privateDir,'tmp','agent-vault-uploads'),backupDir:join(deps.home,'native-agent','vault-backups'),forbidden:[deps.home]}});
  const tools=new AgentVaultTools(vault,service.graphIndex);
  const light=deps.light;
  const dream=new AgentVaultDream({vault,service,agent:{status:()=>light().status(),get options(){return light().options;}},store:deps.store,home:deps.userHome,
   onError:error=>{if(deps.onError)deps.onError(error);else ctx.log.warn({reason:error instanceof Error?error.message:'unknown'},'Memory tidying reported a problem');}});
  // The AgentOS-managed bundle (agent-vault-updater.ts) and the 1.4/1.5 upkeep (agent-vault-maintenance.ts): neither replaces the
  // bundle while the other works on it. The updater exists without a vault too, so a missing bundle can be installed from the app.
  const pausable=vault&&typeof (vault as Partial<PausableVault>).pause==='function'?vault as PausableVault:undefined;
  const maintenance:AgentVaultMaintenance=new AgentVaultMaintenance({vault,homePath:join(deps.home,'native-agent','vault-home'),store:deps.store,updating:()=>updater.running});
  const updater:AgentVaultUpdater=new AgentVaultUpdater({home:deps.home,store:deps.store,vault:()=>pausable,active:()=>vault,busy:()=>maintenance.busy(),
   notify:async text=>{ctx.log.info({text},'Agent Vault 업데이트 알림');await deps.notifyOwner?.(text);}});
  if(deps.autoUpdateTimer!==false)updater.startTimer(isLeaderProcess,error=>{ctx.log.warn({reason:error instanceof Error?error.message:'unknown'},'Agent Vault update check failed');});
  ctx.onClose(async()=>{await updater.close();await maintenance.close();});
  const journal=new WorkJournalUpkeep({vault,store:deps.store,onError:error=>{if(deps.onError)deps.onError(error);else ctx.log.warn({},'작업 기록 정리 실패');}});
  routes(ctx,service,dream,updater,maintenance,journal);
  journal.start();
  ctx.onClose(()=>journal.close());
  await dream.start();
  ctx.onClose(async()=>{await dream.close();});

  if(vault){
   const memory:NativeMemory=service.linker?withAutoLinks(vault,service.linker):vault;
   const withdraw=facade.provide('agent-vault',memory);
   ctx.onClose(()=>{withdraw();});
  }
  if(deps.registerTools!==false)registerTools(ctx,facade,deps);
  setAgentVaultHandles({vault,service,tools,dream,updater,maintenance});
  ctx.onClose(()=>{setAgentVaultHandles(null);});
  ctx.log.info({vault:vault?'on':'no bundle'},'Agent Vault 플러그인 시작');
 }
});

function registerTools(ctx:PluginContext,facade:MemoryFacade,deps:AgentVaultPluginDeps){
 ctx.agent.addTools(run=>facade.available?memoryTools(facade,run.role==='main'&&deps.db?{db:deps.db,sessionId:run.sessionId}:undefined):[]);
}

const ownerOnly=(principal:Principal)=>{if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','Agent Vault 업데이트·관리는 소유자만 할 수 있습니다.',403);return principal;};

function routes(ctx:PluginContext,service:AgentVaultService,dream:AgentVaultDream,updater:AgentVaultUpdater,maintenance:AgentVaultMaintenance,journal:WorkJournalUpkeep){
 const r=ctx.routes;
 const base='/api/agent-vault';
 const read=(request:FastifyRequest)=>ctx.owner(request);
 const change=(request:FastifyRequest)=>ctx.owner(request,{mutation:true});
 const id=(request:FastifyRequest)=>String((request.params as {id?:unknown}).id??'');
 const get=(path:string,run:(request:FastifyRequest,principal:Awaited<ReturnType<typeof read>>)=>unknown):void=>{
  r.get(base+path,async(request,reply)=>{noStore(reply);return run(request,await read(request));});
 };
 get('/status',(_q,p)=>service.status(p));
 get('/notes',(q,p)=>service.list(p,q.query));
 get('/journal',(q,p)=>service.journal(p,q.query));
 get('/journal/housekeeping',(_q,p)=>journal.status(p));
 get('/note',(q,p)=>service.read(p,q.query));
 get('/search',(q,p)=>service.search(p,q.query));
 get('/links',(q,p)=>service.links(p,q.query));
 get('/graph',(q,p)=>service.graph(p,q.query));
 get('/hub',(q,p)=>service.hub(p,q.query));
 r.post(base+'/notes',async request=>service.create(await change(request),request.body));
 r.put(base+'/note',async request=>service.update(await change(request),request.body));
 r.post(base+'/reconsider',async request=>service.reconsider(await change(request),request.body));
 r.post(base+'/import/preview',async request=>service.importPreview(await change(request)));
 r.post(base+'/import/apply',async request=>service.importApply(await change(request),request.body));
 r.post(base+'/uploads',{bodyLimit:4096},async request=>service.uploadStart(await change(request),request.body));
 r.post(base+'/uploads/:id/chunks',{bodyLimit:768*1024},async request=>service.uploadChunk(await change(request),id(request),request.body));
 r.post(base+'/uploads/:id/batch',{bodyLimit:983040},async request=>service.uploadBatch(await change(request),id(request),request.body));
 r.post(base+'/uploads/from-path',{bodyLimit:4096},async request=>service.uploadFromPath(await change(request),request.body));
 r.post(base+'/uploads/:id/skipped',{bodyLimit:256*1024},async request=>service.uploadSkipped(await change(request),id(request),request.body));
 r.post(base+'/uploads/:id/plan',{bodyLimit:4096},async request=>service.uploadPlan(await change(request),id(request),request.body));
 r.post(base+'/uploads/:id/apply',{bodyLimit:900*1024},async request=>service.uploadApply(await change(request),id(request),request.body));
 r.delete(base+'/uploads/:id',async request=>service.uploadCancel(await change(request),id(request)));
 r.post(base+'/uploads/archive',{bodyLimit:4096},async request=>service.uploadArchiveStart(await change(request),request.body));
 r.post(base+'/uploads/:id/archive',{bodyLimit:900*1024},async request=>service.uploadArchivePiece(await change(request),id(request),request.body));
 r.post(base+'/uploads/:id/extract',{bodyLimit:4096},async request=>service.uploadArchiveExtract(await change(request),id(request),request.body));
 r.post(base+'/uploads/:id/job',{bodyLimit:900*1024},async request=>service.uploadJobStart(await change(request),id(request),request.body));
 get('/uploads/:id/job',(q,p)=>service.uploadJob(p,id(q)));
 get('/uploads/jobs',(_q,p)=>service.uploadJobs(p));
 // memory tidying (agent-vault-dream.ts), owner only
 get('/dream',(_q,p)=>dream.status(p));
 r.post(base+'/dream/run',async request=>dream.runNow(await change(request)));
 r.put(base+'/dream/settings',{bodyLimit:4096},async request=>{
  const principal=await change(request);
  if(principal.kind!=='owner'||principal.delegated)throw new AppError('forbidden','기억 정리는 소유자만 실행하고 볼 수 있습니다.',403);
  return dream.updateSettings(request.body);
 });
 // the AgentOS-managed bundle (agent-vault-updater.ts), owner only: status, look now, install/update, rollback, auto-update setting
 get('/update',(_q,p)=>{ownerOnly(p);return updater.status();});
 r.post(base+'/update/check',async request=>{ownerOnly(await change(request));return updater.status({check:true});});
 r.post(base+'/update/apply',{bodyLimit:4096},async request=>{ownerOnly(await change(request));updater.start('update',AgentVaultUpdateRequest.parse(request.body??{}),'owner');return updater.status();});
 r.post(base+'/update/rollback',async request=>{ownerOnly(await change(request));updater.start('rollback',{},'owner');return updater.status();});
 r.put(base+'/update/settings',{bodyLimit:4096},async request=>{ownerOnly(await change(request));await updater.updateSettings(request.body);return updater.status();});
 // 1.4/1.5 upkeep (agent-vault-maintenance.ts), owner only: re-embedding in the background, the wiki lint
 get('/embed',(_q,p)=>maintenance.embedStatus(p));
 r.post(base+'/embed/run',async request=>maintenance.embedStart(await change(request)));
 get('/wiki-lint',(_q,p)=>maintenance.wikiLintStatus(p));
 r.post(base+'/wiki-lint/run',{bodyLimit:4096},async request=>maintenance.wikiLintRun(await change(request),request.body));
}
