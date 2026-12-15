import {z} from 'zod';

/*
 * Moving the settings of an OpenClaw or Hermes Agent installation on this Mac into AgentOS (apps/control/src/agent-migration*.ts,
 * web: apps/web/src/agent-migration.tsx). AgentOS no longer runs or connects host agents; this is a one-way, owner-only copy.
 *
 * GET /api/agent-migration/scan reads the source folders (never writes them) and lists every item with what would happen to it.
 * POST /api/agent-migration/apply copies the items the owner ticked and reports each one. Running it again is safe: items already
 * copied are recognised (a private ledger keeps a salted fingerprint of each copied item) and shown as 이미 가져옴.
 *
 * Secret values (API keys, bot tokens, MCP environment values) never appear in a scan or a result: items only say that a secret
 * is present. `fingerprint` is an HMAC with a private per-install salt, not a hash anyone can test guesses against.
 */

export const MigrationSource=z.enum(['openclaw','hermes']);
export type MigrationSource=z.infer<typeof MigrationSource>;
export const migrationSourceLabels:Record<MigrationSource,string>={openclaw:'OpenClaw',hermes:'Hermes Agent'};

export const MigrationCategory=z.enum(['credential','channel','document','automation','skill','mcp','setting']);
export type MigrationCategory=z.infer<typeof MigrationCategory>;
export const migrationCategoryLabels:Record<MigrationCategory,string>={
 credential:'모델 자격 증명',channel:'채팅 채널',document:'지침·메모리 문서',automation:'예약 작업 → 자동화',skill:'스킬',mcp:'MCP 서버',setting:'기타 설정',
};

/** ready: can be copied · imported: already copied (unchanged since) · conflict: AgentOS already has one · unsupported: cannot be copied, see reason. */
export const MigrationItemStatus=z.enum(['ready','imported','conflict','unsupported']);
export type MigrationItemStatus=z.infer<typeof MigrationItemStatus>;
export const migrationStatusLabels:Record<MigrationItemStatus,string>={ready:'가져올 수 있음',imported:'이미 가져옴',conflict:'이미 있음 (충돌)',unsupported:'지원 안 함'};

/** What to do when AgentOS already has the item: keep AgentOS's (skip), replace it (overwrite), or keep both (channels: merge the allow lists). */
export const MigrationConflictMode=z.enum(['skip','overwrite','both']);
export type MigrationConflictMode=z.infer<typeof MigrationConflictMode>;

export const MigrationItem=z.object({
 /** Stable across scans: source, category and the item's identity in the source (never a secret). */
 id:z.string().min(1).max(300),
 source:MigrationSource,
 category:MigrationCategory,
 label:z.string().max(200),
 /** What was found, without secret values (e.g. "봇 토큰 있음 · 허용 사용자 2명"). */
 detail:z.string().max(500),
 /** Where it was read (file or folder of the source). */
 sourcePath:z.string().max(1000),
 /** Where it goes in AgentOS. */
 target:z.string().max(200),
 status:MigrationItemStatus,
 /** Why it is unsupported or conflicting; what changes for an imported one. */
 reason:z.string().max(500).nullable(),
 /** The choices for a conflict (empty when there is no conflict). */
 conflictModes:z.array(MigrationConflictMode),
 /** The item carries a secret value (key, token) that is copied into AgentOS's private store, never shown. */
 secret:z.boolean(),
 /** Salted fingerprint of the source content; apply refuses an item whose source changed since the scan. */
 fingerprint:z.string().regex(/^[a-f0-9]{16}$/),
 /** When it was copied before, and the AgentOS id or path it became. */
 importedAt:z.string().nullable(),
 ref:z.string().max(500).nullable(),
}).strict();
export type MigrationItem=z.infer<typeof MigrationItem>;

export const MigrationSourceScan=z.object({
 source:MigrationSource,
 label:z.string(),
 detected:z.boolean(),
 /** The source's home folder (also when it was not found). */
 root:z.string(),
 /** Files and folders that were read. */
 paths:z.array(z.string()),
 items:z.array(MigrationItem),
 warnings:z.array(z.string().max(500)),
}).strict();
export type MigrationSourceScan=z.infer<typeof MigrationSourceScan>;

export const MigrationCounts=z.object({ready:z.number().int(),imported:z.number().int(),conflict:z.number().int(),unsupported:z.number().int()}).strict();
export type MigrationCounts=z.infer<typeof MigrationCounts>;
export const MigrationScan=z.object({generatedAt:z.string(),sources:z.array(MigrationSourceScan),counts:MigrationCounts}).strict();
export type MigrationScan=z.infer<typeof MigrationScan>;

export const migrationLimits={maxItems:500} as const;
export const MigrationApplySelection=z.object({
 id:z.string().min(1).max(300),
 /** The fingerprint the scan showed: an item whose source changed since is not applied. */
 fingerprint:z.string().regex(/^[a-f0-9]{16}$/).optional(),
 /** Required for an item in conflict; skip when left out. */
 conflict:MigrationConflictMode.optional(),
}).strict();
export const MigrationApplyInput=z.object({
 items:z.array(MigrationApplySelection).min(1).max(migrationLimits.maxItems),
 /** copy: keys and tokens are copied into AgentOS's private store · omit: only the non-secret parts (allow lists, schedules, …). */
 secrets:z.enum(['copy','omit']).default('copy'),
}).strict();
export type MigrationApplyInput=z.input<typeof MigrationApplyInput>;

/** imported: copied now · already: copied before and unchanged · skipped: the owner chose skip, or secrets were omitted · failed / unsupported: see message. */
export const MigrationOutcome=z.enum(['imported','already','skipped','failed','unsupported']);
export type MigrationOutcome=z.infer<typeof MigrationOutcome>;
export const migrationOutcomeLabels:Record<MigrationOutcome,string>={imported:'가져옴',already:'이미 가져옴',skipped:'건너뜀',failed:'실패',unsupported:'지원 안 함'};
export const MigrationItemResult=z.object({
 id:z.string(),source:MigrationSource,category:MigrationCategory,label:z.string(),
 outcome:MigrationOutcome,
 message:z.string().max(500).nullable(),
 ref:z.string().max(500).nullable(),
}).strict();
export type MigrationItemResult=z.infer<typeof MigrationItemResult>;
export const MigrationApplyResult=z.object({
 finishedAt:z.string(),
 results:z.array(MigrationItemResult),
 counts:z.record(MigrationOutcome,z.number().int()),
}).strict();
export type MigrationApplyResult=z.infer<typeof MigrationApplyResult>;
