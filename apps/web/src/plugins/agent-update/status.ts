import type {ReleaseWatchStatus} from '@agent-os/contracts/upgrade';

/*
 * What 설정 › 업데이트 reads (GET /api/plugins/agent-update/status, /releases) — the types and the query key only, so the screen
 * (panel.tsx), the upgrade window (agent-upgrade.tsx) and the notification center share them without importing each other.
 * Fields added for the unified screen are optional: a Control of an older generation answers without them (zero-downtime update).
 */
export interface UpdateCheck{at:string;channel:string;distTag:string;current:string|null;latest:string|null;available:boolean;downloaded:string|null;error:string|null;source?:'npm'|'github';applying?:string|null}
export interface InstalledReleases{releases:{version:string;installedAt:string}[];last:{at:string;from:string|null;to:string|null;outcome:string;error:string|null}|null;rolledBack:Record<string,number>}
export interface UpdateSettingsView{channel:string;auto:string;keepReleases?:number;watchMinutes?:number;periodicCheck?:boolean;onTui?:boolean}
/** Whether the running database can be used by a kept release (apps/control/src/update-service.ts switchCompat). */
export interface SwitchCompatView{downgrade:boolean;ok:boolean;reason:string|null;migrations:string[];breaking:{name:string;reasons:string[]}[]}
export interface KeptReleaseView{version:string;installedAt:string|null;current:boolean;previous:boolean;rolledBack:number;bundle:boolean;compat:SwitchCompatView|null}
export interface KeptReleasesView{name:string|null;current:string|null;previous:string|null;rollbackTarget:string|null;keep:number;items:KeptReleaseView[]}
/** An install or a way back started from the screen (`agentos update apply|rollback --version X --yes` in its own process). */
export interface UpdateOperationView{kind:'apply'|'rollback';version:string;startedAt:string;running:boolean;finished:boolean;log:string|null}
export interface UpdateStatus{installed?:InstalledReleases|null;installMethod:string;applies:boolean;guidance:string;settings:UpdateSettingsView;last:UpdateCheck|null;checking:boolean;applyCommand:string;releases?:ReleaseWatchStatus|null;
 intervalHours?:number|null;kept?:KeptReleasesView|null;operation?:UpdateOperationView|null}
export interface AvailableReleaseView{version:string;publishedAt:string|null;prerelease:boolean;notes:string|null;current:boolean;kept:boolean;newer:boolean;rolledBack:number;installable:boolean}
export interface AvailableReleasesView{source:'github'|'npm';from:string;items:AvailableReleaseView[]}
/** The one notice of the notification center: a new version (once per version) or, just after an update, the way back. */
export interface UpdateNoticeView{id:string;kind:'available'|'post_update';version:string;title:string;body:string;tone:'info'|'warning';at:string}

export const updateStatusKey=['plugin','agent-update','status'] as const;
export const updateReleasesKey=['plugin','agent-update','releases'] as const;
export const updateNoticeKey=['plugin','agent-update','notice'] as const;
/** Where the unified screen lives; the old "AgentOS 업그레이드" route redirects here (control-panel-items.tsx). */
export const updateSettingsPath='/agent-settings/update';

/** update.auto as the screen offers it: `check` reads as off, with the scheduled check on (settings.periodicCheck says so). */
export type AutoChoice='off'|'download'|'apply';
export const autoChoice=(auto:string):AutoChoice=>auto==='apply'?'apply':auto==='download'?'download':'off';
export const autoLabels:Record<AutoChoice,string>={off:'꺼짐 — 직접 골라 적용',download:'내려받기만',apply:'자동 적용'};

export function updateSummary(status:UpdateStatus):string{
 if(status.installMethod==='source'&&status.releases){
  const r=status.releases;
  if(r.notApplicable)return r.notApplicable;
  if(!r.lastResult)return '아직 확인한 적이 없습니다.'+(r.auto?' 새 릴리스 태그는 자동으로 적용됩니다.':' 자동 업데이트가 꺼져 있어 확인·알림만 합니다.');
  return r.lastResult.message;
 }
 if(!status.applies)return status.guidance;
 const last=status.last;
 if(!last)return '아직 확인한 적이 없습니다.';
 if(last.error)return '지난 확인이 실패했습니다: '+last.error;
 if(last.latest===null)return '자동 확인이 꺼져 있습니다. "새 버전 확인"으로 직접 확인하세요.';
 if(!last.available)return '최신 버전입니다.';
 const auto=autoChoice(status.settings.auto);
 return '새 버전 '+last.latest+'이(가) 있습니다.'+(last.downloaded?' 내려받아 검증해 두었습니다.':'')+(auto==='apply'?' 자동 적용이 켜져 있어 곧 적용합니다.':' 아래 목록에서 골라 적용하세요.');
}
