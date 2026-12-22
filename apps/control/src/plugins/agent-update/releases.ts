import type {FastifyRequest} from 'fastify';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {ReleaseWatchSettings,type ReleaseWatchStatus} from '@agent-os/contracts/upgrade';
import type {PluginContext} from '../../plugin-host.ts';
import type {UpgradeService} from '../../upgrade.ts';
import {ReleaseWatcher,type ReleaseWatcherOptions} from '../../upgrade-releases.ts';

/*
 * Release updates of a source (git) install, owned by the agent-update plugin (docs/release.md, docs/plugins.md §7.2).
 * They are NOT a development feature: production runs from a git checkout without `.agentos-dev` and is updated only by stable
 * release tags (vX.Y.Z). So the ReleaseWatcher and the routes the owner needs to follow and undo a release live here, not in the
 * dev-only agent-upgrade plugin:
 *   GET  /api/upgrade                 status (releases included) for the upgrade window and the notification bell
 *   GET  /api/upgrade/:id             one upgrade
 *   POST /api/upgrade/:id/revert      undo the newest successful upgrade (= go back to the previous release)
 *   PUT  /api/upgrade/releases        upgrade.autoRelease on/off (off, as a new install stores it: a new tag is reported, the owner applies it)
 *   POST /api/upgrade/releases/check  check now
 * Applying stays the core UpgradeService and its detached runner (backup, apply, type check, build, restart, health, rollback).
 * Approving or rejecting an agent's proposal (/api/upgrade/:id/approve|reject) stays in agent-upgrade: only dev mode makes proposals.
 */
export const releaseBridgeCapability='host-bridge:release-update';

export interface ReleaseUpdateBridge {
 upgrade:UpgradeService;
 /** Options of the release watcher without `upgrade` (the bridge's own service is used). Absent = no release watching. */
 releases?:Omit<ReleaseWatcherOptions,'upgrade'>;
 /** Told about the running watcher (null when the plugin stops), for the core's `upgrade.autoRelease` row and CLI status. */
 onReleases?:(watcher:ReleaseWatcher|null)=>void;
}

const Id=z.object({id:z.uuid()});
const notSource=()=>new AppError('not_found','업그레이드 기록은 소스(git) 설치에만 있습니다.',404);
const noReleases=()=>new AppError('not_found','릴리스 자동 업그레이드를 쓸 수 없습니다.',404);

/** The bridge, or undefined when Control does not hand it in (npm/container/os installs, tests). */
export function optionalReleaseBridge(ctx:PluginContext):ReleaseUpdateBridge|undefined{
 try{return ctx.service<ReleaseUpdateBridge>(releaseBridgeCapability);}
 catch(error){ctx.log.info({reason:error instanceof Error?error.message:'unknown'},'No release update service; release watching is off');return undefined;}
}

/** Starts the watcher (when configured) and registers the routes. Returns the watcher for the plugin's own status and tool. */
export function installReleaseUpdates(ctx:PluginContext,bridge:ReleaseUpdateBridge|undefined):ReleaseWatcher|undefined{
 let releases:ReleaseWatcher|undefined;
 if(bridge?.releases){
  releases=new ReleaseWatcher({...bridge.releases,upgrade:bridge.upgrade,onError:error=>{ctx.log.warn({reason:error instanceof Error?error.message:'unknown'},'Release check failed');bridge.releases?.onError?.(error);}});
  const watcher=releases;
  bridge.upgrade.attachReleases(()=>watcher.status());
  watcher.start();
  bridge.onReleases?.(watcher);
  ctx.onClose(()=>{bridge.onReleases?.(null);watcher.close();});
 }
 const read=(request:FastifyRequest)=>ctx.owner(request);
 const change=(request:FastifyRequest)=>ctx.owner(request,{mutation:true});
 const upgrade=()=>{if(!bridge)throw notSource();return bridge.upgrade;};
 const watcher=()=>{if(!releases)throw noReleases();return releases;};
 const id=(request:FastifyRequest)=>Id.parse(request.params).id;
 const r=ctx.routes;
 r.get('/api/upgrade',async request=>{await read(request);return upgrade().status();});
 r.put('/api/upgrade/releases',async request=>{
  await change(request);
  const w=watcher();
  const input=ReleaseWatchSettings.safeParse(request.body);
  if(!input.success)throw new AppError('invalid_input','auto(true/false)를 보내세요.',422);
  return w.setAuto(input.data.auto);
 });
 r.post('/api/upgrade/releases/check',async request=>{await change(request);return watcher().checkNow();});
 r.get('/api/upgrade/:id',async request=>{await read(request);return upgrade().detail(id(request));});
 r.post('/api/upgrade/:id/revert',async request=>{await change(request);return upgrade().revert(id(request),request.body);});
 return releases;
}

/** One paragraph about the release watcher for the chat tool and the panel. */
export function describeReleases(status:ReleaseWatchStatus|null):string{
 if(!status)return '릴리스 감시가 설정되지 않았습니다.';
 if(status.notApplicable)return status.notApplicable;
 const lines=['릴리스 태그 감시: '+(status.remote??'origin')+', '+status.intervalHours+'시간마다, 자동 적용(upgrade.autoRelease): '+(status.auto?'켜짐':'꺼짐 — 확인만 (적용은 소유자가 설정 › 업데이트에서)'),
  '설치된 버전: '+(status.installedVersion??'알 수 없음')+', 원격 최신 태그: '+(status.latestTag??'없음')];
 if(status.lastCheckAt)lines.push('마지막 확인: '+status.lastCheckAt+(status.lastResult?' — '+status.lastResult.message:''));
 else lines.push('아직 확인한 적이 없습니다.');
 if(status.nextCheckAt)lines.push('다음 확인: '+status.nextCheckAt);
 if(status.checking)lines.push('(지금 확인 중입니다)');
 return lines.join('\n');
}
