import {z} from 'zod';

/**
 * Owner-approved AgentOS self-development. A local OpenClaw connection holding source:develop never writes the source tree:
 * it spawns a Pi child on a read-only snapshot, the child publishes a post-image patch artifact, the owner approves each patch
 * and Control applies it to the owner-registered root (CAS against live hashes, backups, tsc, byte-exact restore on failure).
 * Applying never restarts services, runs migrations, builds images or deploys.
 */
export const SOURCE_PATCH_FORMAT='agent-os.source-patch.v1';
export const sourcePatchLimits={files:20,bytes:256*1024} as const;
/** Files above fileBytes are excluded (counted, never read). files/encodedBytes are the library-volume limits; exceeding them refuses the whole snapshot. */
export const sourceSnapshotLimits={files:10_000,encodedBytes:120*1024*1024,fileBytes:1024*1024} as const;
export const sourceEditablePrefixes=['apps/','packages/','scripts/','tests/','infra/'] as const;
export const sourceEditableRootFiles=['README.md','CHANGELOG.md','DEPLOYMENT.md'] as const;
export const sourceMigrationDirectory='packages/db/migrations/';
const Sha=z.string().regex(/^[a-f0-9]{64}$/);
const Base64=z.string().max(400_000).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);

/** Relative POSIX path: no absolute, empty, '.', '..', backslash, NUL or control characters. */
export const SourceRelativePath=z.string().min(1).max(400).refine(value=>!value.startsWith('/')&&!/[\\\u0000-\u001f\u007f]/.test(value)&&value.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'),'Invalid relative source path');
const segmentRules:readonly [RegExp,string][]=[[/^\.git$/,'vcs'],[/^\.private/,'private'],[/^\.env/,'env'],[/^\.qa$/,'qa'],[/^node_modules$/,'dependencies'],[/^(?:dist|\.build|coverage)$/,'build-output']];
const credentialNames=[/^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/,/\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ovpn|gpg|token)$/i,/^\.?(?:npmrc|netrc|pgpass|pypirc)$/i,/^(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|txt|ini))?$/i,/^(?:authorized_keys|known_hosts)$/,/private[-_]?key/i,/^auth(?:-profiles)?\.json$/i,/^service-account.*\.json$/i];
/** Why an entry never enters a source snapshot, or undefined when it may. Directory reasons apply before descending. */
export function sourceSnapshotExclusion(path:string,entry:{directory:boolean;size:number}):string|undefined{
 const parts=path.split('/'),name=parts.at(-1)!;
 for(const part of parts)for(const [rule,reason] of segmentRules)if(rule.test(part))return reason;
 if(entry.directory)return name.startsWith('.')?'hidden':undefined;
 if(name==='.DS_Store')return 'hidden';
 if(credentialNames.some(rule=>rule.test(name)))return 'credential';
 return entry.size>sourceSnapshotLimits.fileBytes?'oversize':undefined;
}
/** Next migration number from existing migration file names; new migrations must take exactly this number. */
export function nextSourceMigration(existing:readonly string[]):string{
 const numbers=existing.map(name=>/^(\d{4})_/.exec(name)?.[1]).filter((value):value is string=>value!==undefined).map(Number);
 return String((numbers.length?Math.max(...numbers):0)+1).padStart(4,'0');
}
/** The editable-path policy. Undefined means allowed; otherwise the refusal reason. Control re-checks it against the live root at apply. */
export function sourcePatchPathProblem(path:string,op:'create'|'modify',migrations:readonly string[]):string|undefined{
 if(!SourceRelativePath.safeParse(path).success)return 'invalid relative path';
 const excluded=sourceSnapshotExclusion(path,{directory:false,size:0});if(excluded)return 'excluded from snapshots ('+excluded+')';
 if(path.split('/').slice(0,-1).some(part=>part.startsWith('.')))return 'hidden directory';
 if(!sourceEditablePrefixes.some(prefix=>path.startsWith(prefix))&&!(sourceEditableRootFiles as readonly string[]).includes(path))return 'outside the editable allowlist (apps/, packages/, scripts/, tests/, infra/, README.md, CHANGELOG.md, DEPLOYMENT.md)';
 const name=path.split('/').at(-1)!;
 if(['package.json','pnpm-lock.yaml','pnpm-workspace.yaml'].includes(name))return 'dependency manifests change installs; edit them manually';
 if(/(?:^|\.)Dockerfile(?:\.|$)/i.test(name)||name==='docker-bake.hcl')return 'image build definitions need a separate owner image rebuild';
 if(/identit(?:y|ies)\.json$/i.test(name)||path.startsWith('infra/')&&/(?:^|-)packages\.json$/.test(name)||/\.lock$/.test(name))return 'image identity and lock files are pinned release evidence';
 if(/entitlements(?:\.plist)?$/i.test(name))return 'code-signing entitlements need manual review';
 if(path.startsWith(sourceMigrationDirectory)){
  if(path.slice(sourceMigrationDirectory.length).includes('/'))return 'migrations live directly in packages/db/migrations';
  if(op!=='create')return 'existing migrations are immutable (forward migrations only)';
  const match=/^(\d{4})_[a-z0-9_]+\.sql$/.exec(name),next=nextSourceMigration(migrations);
  if(!match)return 'migration names must be NNNN_name.sql';
  if(match[1]!==next||migrations.some(existing=>existing.startsWith(match[1]+'_')))return 'a new migration must take the next unused number '+next;
 }
 return undefined;
}

export const SourcePatchFile=z.object({path:SourceRelativePath,op:z.enum(['create','modify']),before_sha256:Sha.nullable(),after_sha256:Sha,after_base64:Base64}).strict();
export const SourcePatch=z.object({format:z.literal(SOURCE_PATCH_FORMAT),base_manifest_hash:Sha,summary:z.string().trim().min(1).max(2000).optional(),files:z.array(SourcePatchFile).min(1).max(sourcePatchLimits.files)}).strict();
export type SourcePatch=z.infer<typeof SourcePatch>;

/** Main-agent tool actions (standalone `agent_os_source`, capability source:develop). The actor is always server-derived. */
export const SourceDevAction=z.discriminatedUnion('action',[
 z.object({action:z.literal('status'),run_id:z.uuid().optional()}).strict(),
 z.object({action:z.literal('develop'),task:z.string().trim().min(1).max(12_000),idempotency_key:z.string().min(1).max(200),model_connection_id:z.uuid().optional(),model:z.string().min(1).max(256).optional()}).strict(),
 z.object({action:z.literal('propose_patch'),run_id:z.uuid(),artifact_id:z.uuid()}).strict(),
 z.object({action:z.literal('patches'),patch_id:z.uuid().optional()}).strict(),
]);
export type SourceDevAction=z.infer<typeof SourceDevAction>;

export const SourceRootInput=z.object({path:z.string().min(1).max(1024)}).strict();
/** The confirm token is the first 12 hex characters of the patch hash the owner reviewed. */
export const sourcePatchConfirm=(patchHash:string)=>patchHash.slice(0,12);
export const SourcePatchDecision=z.object({decision:z.enum(['approve','reject']),confirm:z.string().regex(/^[a-f0-9]{12}$/),skipVerification:z.literal(true).optional()}).strict();
export const SourcePatchRollback=z.object({confirm:z.string().regex(/^[a-f0-9]{12}$/)}).strict();

/** approved = owner approved and the apply is in progress; rolling_back = an owner rollback is in progress. Both are transient. */
export const SourcePatchState=z.enum(['pending','approved','rejected','applied','failed','rolled_back','rolling_back','expired','uncertain']);
export const SourcePatchFileSummary=z.object({path:z.string(),op:z.enum(['create','modify']),before_sha256:Sha.nullable(),after_sha256:Sha,after_bytes:z.number().int().nonnegative(),lines_added:z.number().int().nonnegative().nullable(),lines_removed:z.number().int().nonnegative().nullable()}).strict();
export const SourceVerification=z.object({skipped:z.boolean(),command:z.string().nullable(),exitCode:z.number().int().nullable(),signal:z.string().nullable(),timedOut:z.boolean(),durationMs:z.number().int().nonnegative().nullable(),outputTail:z.string()}).strict();
export const SourcePatchView=z.object({
 id:z.uuid(),run_id:z.uuid(),artifact_id:z.uuid(),proposer:z.object({kind:z.literal('main'),id:z.string()}),root:z.string(),base_manifest_hash:Sha,patch_hash:Sha,confirm:z.string(),summary:z.string().nullable(),
 files:z.array(SourcePatchFileSummary),total_bytes:z.number().int().nonnegative(),state:SourcePatchState,created_at:z.string(),expires_at:z.string(),decided_by:z.string().nullable(),decided_at:z.string().nullable(),
 skip_verification:z.boolean(),result:z.record(z.string(),z.unknown()).nullable(),
});
export type SourcePatchView=z.infer<typeof SourcePatchView>;
export const SourcePatchList=z.object({items:z.array(SourcePatchView)});
/** live: matches_base (diff shown), changed (apply will refuse), missing (modify target gone), exists (create target already present), applied (live equals the post-image). */
export const SourcePatchDetail=SourcePatchView.extend({diffs:z.array(z.object({path:z.string(),live:z.enum(['matches_base','changed','missing','exists','applied','unreadable']),diff:z.string().nullable(),diffTruncated:z.boolean(),afterText:z.string(),afterTruncated:z.boolean()}))});
export type SourcePatchDetail=z.infer<typeof SourcePatchDetail>;
export const SourceRootView=z.object({root:z.object({display:z.string(),registeredAt:z.string(),valid:z.boolean(),problem:z.string().nullable(),verification:z.object({available:z.boolean(),reason:z.string().nullable()})}).nullable(),applying:z.boolean()});
export type SourceRootView=z.infer<typeof SourceRootView>;
