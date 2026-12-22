import type {AgentTool} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {UpdateSettings,updateSettingsFile} from '@agent-os/contracts/npm-package';
import {PackageUpdateWatcher,type PackageCheck,type PackageUpdateWatcherOptions} from '../../package-update.ts';
import type {InstallMethod as CoreInstallMethod} from '@agent-os/contracts/edition';
import {containerUpdateMessage,imageUpdateMessage,packageUpdateMessage} from '../../edition.ts';
import {requesterLabel,wasManager,type NativeRunContext} from '../../native-requester.ts';
import type {ReleaseWatcher} from '../../upgrade-releases.ts';
import {describeReleases} from './releases.ts';

/*
 * Chat tool `agentos_update` (docs/plugins.md §7.2): status / check / download. Never applies an update and never rolls one back
 * (there is no such action on purpose): both replace the running Control, so they stay the owner's — 설정 › 업데이트 or `agentos update`.
 */
export const UpdateToolInput=z.strictObject({action:z.enum(['status','check','download'])});
export const updateToolDescription='AgentOS version and updates; never installs, restarts or rolls back anything. npm/bundle install: status, check (ask the release source now), download (fetch and verify only). Automatic updating is off on a new install: the owner picks a version and applies it in 설정 › 업데이트 or with `agentos update apply [--version X]`, and goes back to a kept release there or with `agentos update rollback` — tell the owner how, do not try it yourself. Source (git) install: every action shows the release-tag watcher (version, newest vX.Y.Z tag, whether upgrade.autoRelease applies it). Container and OS installs get instructions.';
/** The prompt line of the plugin (one sentence; the tool says the rest). */
export function updateGuide(method:InstallMethod):string{
 return method==='source'?'AgentOS (source install): agentos_update shows the release-tag state; applying and undoing a release is the owner\'s, in 설정 › 업데이트.':'AgentOS updates: agentos_update checks and downloads only; the owner applies or rolls back in 설정 › 업데이트 or with `agentos update apply|rollback`.';
}

/** The install methods of the plugin manifest: the detected one, or `os` on the AgentOS OS edition. */
export type InstallMethod=CoreInstallMethod|'os';

/** What the plugin needs from Control (capability `host-bridge:package-update`). */
export interface PackageUpdateBridge extends Omit<PackageUpdateWatcherOptions,'installMethod'|'onError'> {
 installMethod?:InstallMethod;
 onError?:(error:unknown)=>void;
}
export type UpdateWatcherLike=Pick<PackageUpdateWatcher,'status'|'checkNow'>;
export interface UpdateToolDeps {
 method:InstallMethod;
 /** Source (git) installs: the release-tag watcher (status only; the tool never starts a check that could apply). */
 releases?:Pick<ReleaseWatcher,'status'>;
 watcher:UpdateWatcherLike;
 /** A watcher that downloads the verified package even when update.auto is not "download" (the setting is left unchanged). */
 downloader:()=>Pick<PackageUpdateWatcher,'checkNow'>;
}

/** Instructions for installs where Control does not check npm. */
export function updateGuidance(method:InstallMethod):string{
 switch(method){
  case 'npm':return packageUpdateMessage;
  case 'container':return containerUpdateMessage;
  case 'os':return imageUpdateMessage;
  default:return '소스(git) 설치입니다. 원격 저장소의 안정 릴리스 태그(vX.Y.Z)를 6시간마다 확인해 알립니다. 자동 적용(upgrade.autoRelease)이 꺼져 있으면 확인만 하고 소유자가 설정 › 업데이트에서 적용하며, 켜져 있으면 새 태그를 자동 적용합니다(업그레이드 실행기: 백업·검사·재시작·실패 시 롤백). 새로 설치하면 꺼져 있습니다. 되돌리기도 설정 › 업데이트에서 합니다(docs/release.md).';
 }
}

/** Watcher options that force `update.auto = download` for one check, leaving the stored setting untouched. */
export function downloadingOptions(options:PackageUpdateWatcherOptions):PackageUpdateWatcherOptions{
 const store=options.store;
 return {...options,store:{
  get:async name=>{
   if(name!==updateSettingsFile)return store.get(name);
   let current=UpdateSettings.parse({});
   try{current=UpdateSettings.parse(JSON.parse(await store.get(name)??'{}'));}catch{/* defaults */}
   return JSON.stringify({...current,auto:'download'});
  },
  set:(name,value)=>store.set(name,value)
 }};
}

export function describeCheck(check:PackageCheck|null):string{
 if(!check)return '아직 확인한 적이 없습니다.';
 const github=check.source==='github';
 const lines=['마지막 확인: '+check.at+(github?' (GitHub 릴리스 '+check.distTag.replace(/^github:/,'')+')':' (채널 '+check.channel+', dist-tag '+check.distTag+')'),'설치된 버전: '+(check.current??'알 수 없음')];
 if(check.error)lines.push('확인 실패: '+check.error);
 else if(check.latest===null)lines.push('새 버전을 확인하지 않았습니다(주기 확인이 꺼져 있습니다: update.periodicCheck).');
 else lines.push((github?'최신 릴리스: ':'레지스트리 최신: ')+check.latest+(check.available?' — 새 버전이 있습니다.':' — 최신입니다.'));
 if(check.downloaded)lines.push('내려받아 검증해 둔 버전: '+check.downloaded);
 if(check.applying)lines.push('자동 적용(update.auto=apply)을 시작했습니다: agentos update --'+(github?'bundle':'tarball')+' (기록: <홈>/update/apply.log, 결과: agentos update status).');
 else if(check.available)lines.push('적용: 소유자가 설정 › 업데이트에서 버전을 골라 적용하거나 터미널에서 `agentos update` 를 실행합니다(채팅에서는 적용·되돌리기를 하지 않습니다). 자동 업데이트는 설정 update.auto(off|check|download|apply)로 정합니다.');
 return lines.join('\n');
}

const text=(value:string)=>({content:[{type:'text' as const,text:value}],details:null});
const refused=(message:string)=>new AppError('forbidden',message,403);

export function updateTool(deps:UpdateToolDeps,run:NativeRunContext):AgentTool{
 return {
  name:'agentos_update',label:'agentos_update',description:updateToolDescription,executionMode:'sequential',replay:'never',
  parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(UpdateToolInput,{io:'input'})),
  execute:async(_id,args,signal)=>{
   signal?.throwIfAborted();
   const {action}=UpdateToolInput.parse(args??{});
   if(run.role!=='main')throw refused('업데이트 확인은 메인 에이전트만 할 수 있습니다.');
   const {requester,taintedBy}=run.authority();
   if(!wasManager(requester))throw refused('업데이트 확인은 소유자나 관리자가 요청한 실행에서만 할 수 있습니다 (요청자: '+requesterLabel(requester)+').');
   if(taintedBy!==undefined)throw refused('이 실행에 다른 사람('+requesterLabel(taintedBy)+')의 메시지가 들어와 업데이트를 확인하지 않습니다.');
   if(deps.method==='source')return text('설치 방식: 소스(git)\n'+describeReleases(deps.releases?await deps.releases.status():null)+(action==='status'?'':'\n(이 도구는 확인을 시작하지 않습니다: 자동 적용이 켜져 있으면 확인이 곧 적용이기 때문입니다. 지금 확인은 소유자가 업데이트 창에서 합니다.)'));
   if(deps.method!=='npm')return text('설치 방식: '+deps.method+'\n'+updateGuidance(deps.method));
   if(action==='status'){
    const status=await deps.watcher.status();
    return text(['설치 방식: npm 패키지','업데이트 채널: '+status.settings.channel+', 자동(update.auto): '+status.settings.auto,describeCheck(status.last),status.checking?'(지금 확인 중입니다)':'','되돌리기: 소유자가 설정 › 업데이트의 "이전 버전으로 되돌리기" 또는 `agentos update rollback` 으로 합니다(이 도구로는 하지 않습니다).'].filter(Boolean).join('\n'));
   }
   // Never applies (update.auto=apply is left to the scheduled check and the owner's "check now").
   const check=action==='download'?await deps.downloader().checkNow({apply:false}):await deps.watcher.checkNow({apply:false});
   const lines=[describeCheck(check)];
   if(action==='download'&&check.available&&!check.downloaded&&!check.error)lines.push('내려받지 못했습니다.');
   return text(lines.join('\n'));
  },
 };
}
