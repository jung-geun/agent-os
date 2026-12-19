import {AppError} from '@agent-os/contracts';
import {definePlugin} from '../../plugin-host.ts';
import {PackageUpdateWatcher} from '../../package-update.ts';
import {currentEdition,currentInstallMethod} from '../../edition.ts';
import {downloadingOptions,updateGuidance,updateGuide,updateTool,type InstallMethod,type PackageUpdateBridge} from './tool.ts';
import {installReleaseUpdates,optionalReleaseBridge} from './releases.ts';
import {readUpdateState} from '../../agentos-status.ts';

/*
 * agent-update plugin (docs/plugins.md §7.2, §8.2, docs/release.md). Updates of the install itself, on every install method and NOT
 * tied to development mode:
 *  - npm: the daily npm check (PackageUpdateWatcher); settings rows `update.channel` / `update.auto` stay in agentos-settings.ts
 *    (packageUpdateSettingRows) and the file the CLI reads is unchanged. Applying is `agentos update` (scripts/agentos-cli/update.ts).
 *  - source (git checkout): the stable release tags (ReleaseWatcher, releases.ts) with the routes the owner needs to follow and undo a
 *    release (/api/upgrade, /:id, /:id/revert, /releases*). Applying is the core UpgradeService runner (backup, verify, restart, rollback);
 *    `upgrade.autoRelease` (default true) decides whether a new tag is applied or only reported. Production runs this way after
 *    `.agentos-dev` is removed; the dev-only agent-upgrade plugin keeps only proposals (agentos_upgrade, approve/reject, source-dev).
 *  - container / os: guidance only.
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

  ctx.routes.get('/status',async request=>{
   await ctx.owner(request);
   const status=await watcher.status();
   const release=releases?await releases.status():null;
   // Bundle and npm installs: the releases `agentos update` installed and its last result (the upgrade window shows them).
   const state=method==='source'?null:await readUpdateState(bridge.home).catch(()=>null);
   const installed=state?{releases:state.releases.slice(-30).reverse(),last:state.last,rolledBack:state.rolledBack}:null;
   return {installed,installMethod:method,applies:method==='source'?Boolean(releases?.applies):status.applies,guidance:updateGuidance(method),settings:status.settings,last:status.last,checking:status.checking||Boolean(release?.checking),applyCommand:method==='source'?'upgrade.autoRelease':'agentos update',releases:release};
  });
  ctx.routes.post('/check',{bodyLimit:1024},async request=>{
   await ctx.owner(request,{mutation:true});
   if(method==='source'&&releases?.applies)return {last:null,releases:await releases.checkNow()};
   if(!watcher.applies)throw new AppError('update_not_applicable',updateGuidance(method),409);
   return {last:await watcher.checkNow()};
  });

  ctx.agent.addTools(run=>[updateTool({method,watcher,downloader:()=>new PackageUpdateWatcher(downloadingOptions(options)),...releases?{releases}:{}},run)]);
  ctx.agent.addGuide(role=>role==='main'?updateGuide(method):'');
 }
});
