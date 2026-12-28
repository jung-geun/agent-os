import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {PackageVersion,UpdateAuto,UpdateChannel,periodicCheckOf,updateDefaults} from '@agent-os/contracts/npm-package';
import {definePlugin} from '../../plugin-host.ts';
import {PackageUpdateWatcher,writeUpdateSettings} from '../../package-update.ts';
import {currentEdition,currentInstallMethod} from '../../edition.ts';
import {downloadingOptions,updateGuidance,updateGuide,updateTool,type InstallMethod,type PackageUpdateBridge} from './tool.ts';
import {installReleaseUpdates,optionalReleaseBridge} from './releases.ts';
import {readUpdateState} from '../../agentos-status.ts';
import {cachedProgressView,publicUpdateText} from '../../update-progress.ts';
import {availableReleases,downgradeGuidance,keptReleases} from '../../update-service.ts';

/*
 * agent-update plugin (docs/plugins.md §7.2, §8.2, docs/release.md). Updates of the install itself, on every install method and NOT
 * tied to development mode — ONE feature and one screen (설정 › 업데이트), whatever the install method:
 *  - npm / release bundle: the scheduled check (PackageUpdateWatcher) only tells unless `update.auto` is download or apply (a new install stores off); the owner picks a
 *    version from the list (GET /releases) and installs it (POST /apply), or goes back to a kept release (POST /rollback). Both start
 *    `agentos update apply|rollback --version X --yes` of the active release in its own process (scripts/agentos-cli/update.ts): the
 *    same code as the terminal. Settings rows stay in agentos-settings.ts (packageUpdateSettingRows); PUT /settings writes the same file.
 *  - source (git checkout): the stable release tags (ReleaseWatcher, releases.ts) with the routes the owner needs to follow and undo a
 *    release (/api/upgrade, /:id, /:id/revert, /releases*). Applying is the core UpgradeService runner (backup, verify, restart, rollback);
 *    `upgrade.autoRelease` (stored false on a new install) decides whether a new tag is applied or only reported; POST /apply applies the reported tag
 *    once. Production runs this way after `.agentos-dev` is removed; the dev-only agent-upgrade plugin keeps only proposals.
 *  - container / os: guidance only.
 * GET /progress says where a running update is — whoever started it (this screen, update.auto=apply, a terminal) — from the file the
 * updater writes (update-progress.ts), so it goes on over the restart or the switch of Control, and which version answers.
 * Every route is owner-only (manifest `agent: deny`): the chat tool agentos_update reads and downloads, it never installs or goes back.
 * Control passes `host-bridge:package-update` (PackageUpdateBridge) and, on a source install, `host-bridge:release-update`.
 */
export const bridgeCapability='host-bridge:package-update';

function methodOf(bridge:PackageUpdateBridge):InstallMethod{return bridge.installMethod??(currentEdition()==='os'?'os':currentInstallMethod());}

export default definePlugin({
 activate(ctx){
  const bridge=ctx.service<PackageUpdateBridge>(bridgeCapability);
  const method=methodOf(bridge);
  const options={...bridge,installMethod:method==='npm'?'npm' as const:'source' as const,onError:(error:unknown)=>{ctx.log.warn({error:error instanceof Error?error.message:String(error)},'npm 업데이트 확인 실패');bridge.onError?.(error);}};
  const watcher=new PackageUpdateWatcher(options);
  watcher.start();// idle unless npm
  ctx.onClose(()=>watcher.close());
  // Source installs: release tags. The routes exist on every install (manifest legacyRoutes) and answer 404 where there is no bridge.
  const releases=installReleaseUpdates(ctx,method==='source'?optionalReleaseBridge(ctx):undefined);

  // Read once: after a switch the files say another version than the one that runs here.
  const runningVersion=watcher.applies?watcher.installedVersion().catch(()=>null):Promise.resolve(null);
  const progress=cachedProgressView(bridge.home,()=>runningVersion);

  const packaged=()=>{if(!watcher.applies)throw new AppError('update_not_applicable',updateGuidance(method),409);};
  ctx.routes.get('/status',async request=>{
   await ctx.owner(request);
   const status=await watcher.status();
   const release=releases?await releases.status():null;
   // Bundle and npm installs: the releases `agentos update` installed and its last result, the releases still kept for going back
   // (with the verdict whether the database allows it) and what the owner started from this screen.
   const state=method==='source'?null:await readUpdateState(bridge.home).catch(()=>null);
   const installed=state?{releases:state.releases.slice(-30).reverse(),last:state.last?{...state.last,error:state.last.error?publicUpdateText(state.last.error,bridge.home):state.last.error}:state.last,rolledBack:state.rolledBack}:null;
   const operation=watcher.applies?await watcher.operation():null;
   const kept=watcher.applies?await keptReleases(bridge.home).catch(()=>null):null;
   const settings={...status.settings,keepReleases:status.settings.keepReleases??updateDefaults.keepReleases,watchMinutes:status.settings.watchMinutes??updateDefaults.watchMinutes,periodicCheck:periodicCheckOf(status.settings)};
   return {installed,installMethod:method,applies:method==='source'?Boolean(releases?.applies):status.applies,guidance:updateGuidance(method),settings,last:status.last,checking:status.checking||Boolean(release?.checking),
    applyCommand:method==='source'?'upgrade.autoRelease':'agentos update',releases:release,intervalHours:method==='source'?release?.intervalHours??null:status.intervalHours,kept,
    operation:operation?.log?{...operation,log:publicUpdateText(operation.log,bridge.home)}:operation};
  });
  ctx.routes.get('/progress',async(request,reply)=>{
   await ctx.owner(request);
   reply.header('cache-control','no-store');
   return watcher.applies?await progress():{format:1,now:new Date().toISOString(),running:null,update:null,drain:null,blocked:null};
  });
  // Looking only: the owner's "새 버전 확인" never installs (the scheduled check of update.auto=apply does, and POST /apply).
  ctx.routes.post('/check',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   if(method==='source'&&releases?.applies)return {last:null,releases:await releases.checkNow()};
   packaged();
   return {last:await watcher.checkNow({apply:false})};
  });
  // The newest releases that can be installed, with notes (GitHub release notes, else the installed CHANGELOG section).
  ctx.routes.get('/releases',async request=>{
   await ctx.owner(request);
   packaged();
   const limit=z.coerce.number().int().min(1).max(30).catch(8).parse((request.query as {limit?:unknown}|undefined)?.limit);
   try{return await availableReleases({home:bridge.home,...bridge.env?{env:bridge.env}:{},...bridge.fetch?{fetch:bridge.fetch}:{},limit});}
   catch(error){throw new AppError('update_source_unreachable','릴리스 목록을 읽지 못했습니다: '+(error instanceof Error?error.message.split('\n')[0]:'알 수 없는 오류'),502);}
  });
  // Install the chosen version: `agentos update apply --version X --yes` in its own process (source: the reported tag, once).
  ctx.routes.post('/apply',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   if(method==='source'&&releases?.applies)return {operation:null,releases:await releases.applyNow()};
   packaged();
   const input=z.strictObject({version:PackageVersion}).safeParse(request.body);
   if(!input.success)throw new AppError('invalid_input','version(설치할 버전)을 보내세요.',422);
   const operation=await watcher.operate('apply',input.data.version);
   progress.forget();
   return {operation};
  });
  // Back to a release still kept under <home>/releases. Refused when that release cannot read the database as it is (the terminal's
  // --force is not offered here), and without the owner's acknowledgement that the database is not migrated back.
  ctx.routes.post('/rollback',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   packaged();
   const input=z.strictObject({version:PackageVersion.optional(),acknowledge:z.literal(true)}).safeParse(request.body);
   if(!input.success)throw new AppError('invalid_input','acknowledge:true(DB 마이그레이션은 되돌리지 않음을 확인)와 version(생략하면 바로 전 릴리스)을 보내세요.',422);
   const kept=await keptReleases(bridge.home),version=input.data.version??kept.rollbackTarget;
   if(!version)throw new AppError('rollback_unavailable','되돌릴 수 있는 보관된 이전 릴리스가 없습니다.',409);
   const entry=kept.items.find(item=>item.version===version);
   if(!entry||entry.current)throw new AppError('rollback_unavailable',entry?'지금 버전이 이미 '+version+' 입니다.':version+'은(는) 보관된 릴리스가 아닙니다. 릴리스 목록에서 골라 다시 설치하세요.',409);
   if(entry.compat&&!entry.compat.ok)throw new AppError('rollback_incompatible',version+'(으)로 되돌릴 수 없습니다: '+entry.compat.reason+'\n'+downgradeGuidance(version),409);
   const operation=await watcher.operate('rollback',version);
   progress.forget();
   return {operation};
  });
  // The same file as the settings rows update.* (and `agentos update` reads): only the keys sent change.
  ctx.routes.put('/settings',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   packaged();
   const input=z.strictObject({auto:UpdateAuto.optional(),channel:UpdateChannel.optional(),keepReleases:z.number().int().min(2).max(10).optional(),watchMinutes:z.number().int().min(0).max(120).optional(),periodicCheck:z.boolean().optional(),onTui:z.boolean().optional()}).safeParse(request.body);
   if(!input.success||!Object.keys(input.data).length)throw new AppError('invalid_input','auto(off|download|apply), channel, keepReleases(2~10), watchMinutes(0~120), periodicCheck, onTui 중 바꿀 값을 보내세요.',422);
   const change=Object.fromEntries(Object.entries(input.data).filter(([,value])=>value!==undefined));
   return {settings:await writeUpdateSettings(bridge.store,change)};
  });
  // One notice for the notification center: a new version (once per version) or, just after an update, the way back.
  ctx.routes.get('/notice',async request=>{await ctx.owner(request);return {notice:await watcher.notice()};});
  ctx.routes.post('/notice/dismiss',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   const input=z.strictObject({id:z.string().min(1).max(200)}).safeParse(request.body);
   if(!input.success)throw new AppError('invalid_input','id를 보내세요.',422);
   await watcher.dismissNotice(input.data.id);
   return {notice:await watcher.notice()};
  });

  ctx.agent.addTools(run=>[updateTool({method,watcher,downloader:()=>new PackageUpdateWatcher(downloadingOptions(options)),...releases?{releases}:{}},run)]);
  ctx.agent.addGuide(role=>role==='main'?updateGuide(method):'');
 }
});
