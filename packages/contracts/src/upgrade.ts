import {z} from 'zod';
import {BootcStatus,Edition,InstallMethod,UpdateMethod} from './edition.ts';

/**
 * Developing AgentOS from inside AgentOS, and putting the result on the running install safely.
 * An agent changes a private copy of the source (the candidate). It never writes the live tree: it proposes the difference, the
 * owner reviews it, and only then a separate runner freezes it, backs up, stops AgentOS, applies it, checks that it compiles and
 * builds, restarts, waits for readiness and puts the old files back if any of that fails.
 */
export const UPGRADE_FORMAT='agent-os.upgrade.v1';
export const upgradeLimits={files:200,bytes:8*1024*1024,fileBytes:2*1024*1024,pendingMs:24*60*60*1000} as const;
const Sha=z.string().regex(/^[a-f0-9]{64}$/);
const Confirm=z.string().regex(/^[a-f0-9]{12}$/);

/**
 * pending: waiting for the owner. approved/running: the runner owns it. succeeded: live is the new version.
 * rolled_back: the new version failed a check and the previous files are back and healthy. failed: nothing was changed.
 * uncertain: a rollback itself failed; the files saved for it are still on disk and the owner must look.
 * manual: a tagged release needs something the pipeline cannot do safely (dependencies, images, migrations); nothing was changed and
 * the owner installs it by hand.
 */
export const UpgradeState=z.enum(['pending','approved','running','succeeded','rolled_back','failed','rejected','expired','uncertain','reverted','manual']);
export type UpgradeState=z.infer<typeof UpgradeState>;
export const upgradeBusyStates:readonly UpgradeState[]=['approved','running'];

export const UpgradeFile=z.object({
 path:z.string().min(1).max(400),op:z.enum(['create','modify','delete']),
 before_sha256:Sha.nullable(),after_sha256:Sha.nullable(),after_bytes:z.number().int().nonnegative(),mode:z.number().int().nonnegative(),
 lines_added:z.number().int().nonnegative().nullable(),lines_removed:z.number().int().nonnegative().nullable(),
}).strict();
export type UpgradeFile=z.infer<typeof UpgradeFile>;

export const UpgradeStepName=z.enum(['drain','recheck','backup','stop','apply','verify','build','start','health','rollback','revert']);
export const UpgradeStep=z.object({name:UpgradeStepName,state:z.enum(['running','ok','failed','skipped']),detail:z.string().max(2000),at:z.string()}).strict();
export type UpgradeStep=z.infer<typeof UpgradeStep>;

/** Stable release tags only: vMAJOR.MINOR.PATCH, no pre-release or build suffix. */
export const RELEASE_TAG=/^v(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/;
export const ReleaseTag=z.string().regex(RELEASE_TAG);
export const UpgradeProblem=z.object({path:z.string().max(400),reason:z.string().max(400)}).strict();

/**
 * How an upgrade reaches the running AgentOS, the lightest that is certain for every changed file (see upgrade-classify.ts):
 * none: documentation and tests only, nothing running reads them. web: only the web app; a new bundle is built next to the served
 * one and swapped in while Control keeps running. worker: only code the per-request provider worker loads; the next request forks
 * the new code and running ones finish on the old. restart: everything else (Control, shared packages, migrations), the full
 * backup → stop → apply → build → start pipeline.
 */
export const UpgradeReloadMode=z.enum(['none','web','worker','restart']);
export type UpgradeReloadMode=z.infer<typeof UpgradeReloadMode>;
export const UpgradeReload=z.object({
 mode:UpgradeReloadMode,
 /** Why this mode, most important first (e.g. which file made a restart necessary). */
 reasons:z.array(z.string().max(400)).max(20),
 /** Expected seconds AgentOS does not answer requests; 0 for the live modes. */
 downtimeSeconds:z.number().int().nonnegative(),
}).strict();
export type UpgradeReload=z.infer<typeof UpgradeReload>;

export const UpgradeProposal=z.object({
 id:z.uuid(),
 /** release: a stable GitHub tag applied automatically, without owner approval. */
 proposer:z.enum(['agent','owner','release']),summary:z.string().max(4000),
 /** The release tag (proposer 'release'). */
 version:ReleaseTag.optional(),
 /** Why a release could not be applied automatically (state 'manual'). */
 problems:z.array(UpgradeProblem).max(50).optional(),createdAt:z.string(),expiresAt:z.string(),decidedAt:z.string().nullable(),
 files:z.array(UpgradeFile).max(upgradeLimits.files),totalBytes:z.number().int().nonnegative(),
 /** New database migrations the upgrade carries. Rolling the code back does not undo them. */
 migrations:z.array(z.string()),
 /** How it is applied; absent on proposals made before live upgrades existed, which are full restarts. */
 reload:UpgradeReload.optional(),
 manifestHash:Sha,confirm:Confirm,state:UpgradeState,steps:z.array(UpgradeStep),
 result:z.object({message:z.string().max(2000),backup:z.string().nullable()}).strict().nullable(),
}).strict();
export type UpgradeProposal=z.infer<typeof UpgradeProposal>;

export const UpgradeDetail=UpgradeProposal.extend({diffs:z.array(z.object({path:z.string(),diff:z.string().nullable(),truncated:z.boolean()}).strict())});
export type UpgradeDetail=z.infer<typeof UpgradeDetail>;

export const ReleaseCheckState=z.enum(['up_to_date','applying','manual','deferred','available','failed','no_tags','skipped']);
export type ReleaseCheckState=z.infer<typeof ReleaseCheckState>;
/** The automatic release upgrades: what the watcher last saw and did. */
export const ReleaseWatchStatus=z.object({
 /** The owner's switch; default on. Off still checks (so the owner sees new tags) but never applies. */
 auto:z.boolean(),
 intervalHours:z.number().positive(),
 /** The git remote polled, with any credentials removed; null when it could not be determined. */
 remote:z.string().nullable(),
 installedVersion:z.string().nullable(),
 latestTag:ReleaseTag.nullable(),
 lastCheckAt:z.string().nullable(),
 nextCheckAt:z.string().nullable(),
 checking:z.boolean(),
 lastResult:z.object({state:ReleaseCheckState,message:z.string().max(2000),tag:ReleaseTag.nullable(),at:z.string()}).strict().nullable(),
 /** Set when the watcher is idle on purpose (a source install without .git); the reason in plain words. */
 notApplicable:z.string().optional(),
}).strict();
export type ReleaseWatchStatus=z.infer<typeof ReleaseWatchStatus>;
export const ReleaseWatchSettings=z.object({auto:z.boolean()}).strict();

/**
 * The edition part of the upgrade status. updateMethod 'image' (AgentOS OS): the install is a read-only image, so proposals cannot be
 * applied in place; the owner updates with `sudo bootc upgrade`, and `bootc` is that command's read-only status (null elsewhere).
 */
export const UpgradeEdition=z.object({edition:Edition,name:z.string(),label:z.string(),updateMethod:UpdateMethod,hint:z.string(),bootc:BootcStatus.nullable(),
 /** source checkout or npm package (docs/install.md); an npm install is updated with `agentos update`, not by proposals. */
 installMethod:InstallMethod.optional()}).strict();
export type UpgradeEdition=z.infer<typeof UpgradeEdition>;

export const UpgradeStatus=z.object({
 /** True while a runner is applying or reverting; AgentOS may restart during that time. */
 busy:z.boolean(),
 /** Where the agent's copy lives, relative to its workspace, or null when none has been prepared. */
 candidate:z.string().nullable(),
 items:z.array(UpgradeProposal),
 /** Present when Control runs the release watcher. */
 releases:ReleaseWatchStatus.optional(),
 /** Which edition this is and how it is updated (docs/editions.md); absent from older Controls. */
 edition:UpgradeEdition.optional(),
}).strict();
export type UpgradeStatus=z.infer<typeof UpgradeStatus>;

export const UpgradeApprove=z.object({confirm:Confirm,acceptMigrations:z.literal(true).optional()}).strict();
export const UpgradeRevert=z.object({confirm:Confirm}).strict();

/** `agentos_upgrade` tool input. The agent can prepare and propose; deciding is the owner's alone. */
export const UpgradeAction=z.discriminatedUnion('action',[
 z.object({action:z.literal('status')}).strict(),
 z.object({action:z.literal('prepare'),reset:z.boolean().optional()}).strict(),
 z.object({action:z.literal('sync')}).strict(),
 z.object({action:z.literal('plan')}).strict(),
 z.object({action:z.literal('propose'),summary:z.string().trim().min(1).max(2000)}).strict(),
]);
export type UpgradeAction=z.infer<typeof UpgradeAction>;
