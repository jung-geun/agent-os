import {z} from 'zod';

/*
 * AgentOS as an npm package (docs/install.md, docs/release.md): the macOS and Linux native editions installed with
 * `npm i -g <name>` (or `npx <name> install`) and updated with `agentos update`.
 *
 * - scripts/build-npm-package.ts writes dist/npm/<name>/ (generated package.json, sources, prebuilt web, manifest.json) and one
 *   package per platform with the native helpers (host bridge, PTY, VZ runners, Linux exec sandbox).
 * - An installed release lives in <home>/releases/<version>/ (an npm global prefix: lib/node_modules/<name>), and <home>/current
 *   points at the package root of the active one. Services (LaunchAgent / systemd user unit) only name <home>/current.
 *
 * The name is one constant: change PACKAGE_NAME (and nothing else) to publish under another name.
 */
export const PACKAGE_NAME='@agentos-ai/agentos';
/** Platform packages: `<PACKAGE_NAME>-<os>-<arch>` (optionalDependencies with os/cpu, like @openai/codex and Claude Code). */
export const packagePlatforms=['darwin-arm64','linux-arm64','linux-x64'] as const;
export type PackagePlatform=typeof packagePlatforms[number];
export const platformPackageName=(platform:PackagePlatform,name=PACKAGE_NAME)=>name+'-'+platform;
export function hostPackagePlatform(platform:NodeJS.Platform=process.platform,arch:string=process.arch):PackagePlatform|null{
 const key=platform+'-'+arch;
 return (packagePlatforms as readonly string[]).includes(key)?key as PackagePlatform:null;
}

/**
 * Native helpers per platform: where a platform package keeps the file (`bin/<file>`) and where the runtime looks for it
 * (`.build/...` under the install root — the paths apps/control and scripts/services.ts already use).
 * `required` ones stop `agentos doctor` with an error; the others only limit a feature.
 */
export interface NativeBinary {file:string;target:string;required:boolean;purpose:string}
const hostBridge:NativeBinary={file:'host-bridge',target:'.build/host-bridge/host-bridge',required:true,purpose:'host bridge daemon (Control ↔ this computer)'};
const supervisor:NativeBinary={file:'supervisor',target:'.build/supervisor/supervisor',required:false,purpose:'supervisor and Control router (without it the TypeScript supervisor runs)'};
const hostPty:NativeBinary={file:'host-pty',target:'.build/host-pty/host-pty',required:false,purpose:'terminal (PTY) helper for host agent terminals'};
export const jobRunner:NativeBinary={file:'job-runner',target:'.build/job-runner/job-runner',required:false,purpose:'durable command runner (Node fallback)'};
// Required in new builds, but optional at runtime (also allows old bundles to be staged/rolled back).
export const diskScanner:NativeBinary={file:'agentos-diskscan',target:'.build/disk-scan/agentos-diskscan',required:false,purpose:'disk explorer scanner (TypeScript fallback)'};
export const nativeBinaries:Record<PackagePlatform,readonly NativeBinary[]>={
 'darwin-arm64':[hostBridge,supervisor,hostPty,jobRunner,diskScanner,
  {file:'host-sensors',target:'.build/metrics/host-sensors',required:false,purpose:'host sensors (temperature, power)'},
  {file:'cache-cleanup',target:'.build/metrics/cache-cleanup',required:false,purpose:'npm cache cleanup helper'},
  {file:'vz-sandbox-runner',target:'.build/vz/vz-sandbox-runner',required:false,purpose:'macOS VZ computers (signed, virtualization entitlement)'},
  {file:'vz-linux-runner',target:'.build/vz/vz-linux-runner',required:false,purpose:'agentos vm (Linux VM on this Mac, signed)'}],
 'linux-arm64':[hostBridge,supervisor,hostPty,jobRunner,diskScanner,{file:'native-exec-sandbox',target:'.build/native-exec-sandbox/native-exec-sandbox',required:false,purpose:'Landlock + seccomp exec sandbox'}],
 'linux-x64':[hostBridge,supervisor,hostPty,jobRunner,diskScanner,{file:'native-exec-sandbox',target:'.build/native-exec-sandbox/native-exec-sandbox',required:false,purpose:'Landlock + seccomp exec sandbox'}],
};

/** Update channels and the npm dist-tag each follows. */
export const updateChannels=['stable','beta'] as const;
export const UpdateChannel=z.enum(updateChannels);
export type UpdateChannel=z.infer<typeof UpdateChannel>;
export const channelDistTag:Record<UpdateChannel,string>={stable:'latest',beta:'beta'};
/**
 * off: nothing is downloaded or applied by itself, and nothing is looked up either unless `periodicCheck` is true;
 * check: look on the schedule and tell the owner once per version (what a missing value means); download: also fetch and verify, never apply;
 * apply: fetch, verify and apply it with `agentos update` (stop → database snapshot → switch → start → health, rolled back on failure),
 * skipped while agent work runs. `agentos switch-install` sets apply when the source install it replaces applied release tags itself.
 */
export const UpdateAuto=z.enum(['off','check','download','apply']);
export type UpdateAuto=z.infer<typeof UpdateAuto>;
/** Owner settings `update.channel` / `update.auto` (private/package-update-settings.json, apps/control/src/package-update.ts). */
/**
 * zeroDowntime: 'auto' runs a release-bundle install's Control as generations behind the supervisor's router, so `agentos update`
 * switches without stopping work (docs/zero-downtime-update.md); 'off' keeps the stop-and-restart path. Read when the supervisor
 * starts its services (so a change applies after `agentos down` + `agentos up`). maxDrainMinutes: how long an old generation may
 * finish its runs before they are stopped at a safe point and continued by the new one.
 */
export const ZeroDowntimeSetting=z.enum(['auto','off']);
/** Which supervisor runs: auto is the platform's default (scripts/rust-supervisor.ts); an older release ignores and drops it. */
export const SupervisorSetting=z.enum(['auto','rust','node']);
export type SupervisorSetting=z.infer<typeof SupervisorSetting>;
export const UpdateSettings=z.object({channel:UpdateChannel.default('stable'),auto:UpdateAuto.default('check'),zeroDowntime:ZeroDowntimeSetting.optional(),maxDrainMinutes:z.number().int().min(1).max(1440).optional(),
 /** Releases kept under <home>/releases for going back (default 2; the current and last successfully run one are always kept). */
 keepReleases:z.number().int().min(2).max(10).optional(),
 /** Independently of Control’s scheduled updates, apply newer versions when the owner opens the TUI. */
 onTui:z.boolean().optional(),
 /** Minutes after an update in which Control watches run failures and offers going back (default 10; 0 = off). */
 watchMinutes:z.number().int().min(0).max(120).optional(),
 /**
  * Whether Control looks for new versions on its schedule while `auto` neither downloads nor applies. Absent: whatever `auto` always
  * meant — check looks, off does not. The owner's "check now" and `agentos update` work either way.
  */
 periodicCheck:z.boolean().optional(),supervisor:SupervisorSetting.optional()}).strip();
/** Absent settings: two kept releases, ten minutes of watching after an update. */
export const updateDefaults={keepReleases:2,watchMinutes:10} as const;
/** Whether the setting downloads or applies by itself (off and check never do). */
export const updateAutoActs=(auto:UpdateAuto)=>auto==='download'||auto==='apply';
/** Whether the scheduled check runs with these settings while `auto` does not act. */
export const periodicCheckOf=(settings:{auto:UpdateAuto;periodicCheck?:boolean|undefined})=>settings.periodicCheck??settings.auto!=='off';
/**
 * Automatic updates are off on a NEW install (owner, 2026-12-20): initializeConfig (apps/control/src/config.ts) stores these two values
 * when it configures a home for the first time. The schema defaults above stay what they were, so an install from before that has no
 * stored value keeps behaving exactly as it did: a package install looks and tells, a source install applies release tags.
 */
export const newInstallUpdateSettings={channel:'stable',auto:'off',periodicCheck:true} as const;
export const releaseWatchFile='upgrade-releases.json';
export const newInstallReleaseWatch={auto:false} as const;
/** Absent settings: zero-downtime on (where the install supports it), 30 minutes of drain. */
export const zeroDowntimeDefaults={zeroDowntime:'auto' as const,maxDrainMinutes:30};
export type UpdateSettings=z.infer<typeof UpdateSettings>;
export const updateSettingsFile='package-update-settings.json';

/** manifest.json at the package root: every file's sha256 (except package.json and the manifest itself), written by the build. */
export const PACKAGE_MANIFEST_FORMAT='agentos-package/1';
const Sha256=z.string().regex(/^[a-f0-9]{64}$/);
export const PackageManifest=z.object({
 format:z.literal(PACKAGE_MANIFEST_FORMAT),
 name:z.string().min(1),
 version:z.string().min(1),
 builtAt:z.iso.datetime(),
 /** sha256 over the sorted (path, sha256) list of the source files that went in (generated files excluded). */
 sourceHash:Sha256,
 node:z.string(),
 /** sha256 of the generated package.json: the dependency list cannot change without the manifest noticing. */
 packageJson:Sha256,
 platforms:z.array(z.enum(packagePlatforms)),
 files:z.record(z.string(),Sha256),
}).strict();
export type PackageManifest=z.infer<typeof PackageManifest>;
/** manifest.json of a platform package. */
export const PlatformManifest=z.object({format:z.literal(PACKAGE_MANIFEST_FORMAT),name:z.string(),version:z.string(),platform:z.enum(packagePlatforms),builtAt:z.iso.datetime(),files:z.record(z.string(),Sha256)}).strict();
export type PlatformManifest=z.infer<typeof PlatformManifest>;

/** Release versions are npm semver (1.2.3, 1.2.3-beta.1); a local build of a working copy gets `+local.N`. */
export const PackageVersion=z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/).max(80);

/** <home>/update/state.json: what `agentos update status` shows and the watcher in Control updates. */
export const UpdateResult=z.object({
 at:z.string(),from:z.string().nullable(),to:z.string().nullable(),
 outcome:z.enum(['succeeded','rolled_back','failed','up_to_date','checked']),
 error:z.string().nullable().default(null),
}).strip();
export type UpdateResult=z.infer<typeof UpdateResult>;
export const UpdateState=z.object({
 registry:z.string().nullable().default(null),
 current:z.string().nullable().default(null),
 previous:z.string().nullable().default(null),
 /** Most recent first; recorded only after readiness or a completed generation promotion. */
 successfulRuns:z.array(PackageVersion).default([]),
 /** Effective limit of the last release operation, including any one-shot --keep, for deferred cleanup. */
 retentionKeep:z.number().int().min(2).max(10).optional(),
 lastCheckAt:z.string().nullable().default(null),
 latest:z.object({channel:UpdateChannel,version:z.string()}).nullable().default(null),
 /** Versions taken back after a failed health check, with how often: twice means automatic offers skip it. */
 rolledBack:z.record(z.string(),z.number().int().min(1)).default({}),
 /** Downloaded and verified (update.auto=download), waiting for the owner. */
 downloaded:z.object({version:z.string(),tarball:z.string(),integrity:z.string()}).nullable().default(null),
 last:UpdateResult.nullable().default(null),
 releases:z.array(z.object({version:z.string(),installedAt:z.string()})).default([]),
}).strip();
export type UpdateState=z.infer<typeof UpdateState>;
