import {z} from 'zod';

/*
 * Skill workshop (apps/control/src/skill-workshop.ts): after a successful main run with many tool calls, a small model may turn the
 * procedure into a SKILL.md draft. Drafts wait for the owner ("pending"); only approved ones reach the agent (skill_read) and the
 * Library. Owner-only routes: GET /api/skill-workshop, POST /api/skill-workshop/:id/{approve,reject,revert}, DELETE /api/skill-workshop/:id.
 */
export const SkillDraftState=z.enum(['pending','approved','rejected']);
export type SkillDraftState=z.infer<typeof SkillDraftState>;
export const skillNamePattern=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SkillSource=z.enum(['workshop','manual','import']);
export type SkillSource=z.infer<typeof SkillSource>;
export const skillSourceLabels:Record<SkillSource,string>={workshop:'워크숍',manual:'직접 추가',import:'가져옴'};
/** Limits of skills the owner adds (도구·스킬 app): the whole SKILL.md, the files a folder scan reads and lists. */
export const skillLimits={maxNameLength:64,maxDescriptionChars:1024,maxContentChars:60_000,maxFileBytes:256*1024,maxScanResults:200,maxScanDirectories:2000} as const;

export const SkillWorkshopSettings=z.object({
 enabled:z.boolean().default(false),
 /** Tool calls a main run must have made before it is considered (its own calls, not its sub-agents'). */
 minToolCalls:z.number().int().min(3).max(200).default(8),
 /** Drafts made per day (owner's local day) at most. */
 dailyLimit:z.number().int().min(1).max(50).default(5),
 /** An approved skill not read for this many days is shown as a clean-up candidate. */
 staleDays:z.number().int().min(7).max(3650).default(60),
}).strict();
export type SkillWorkshopSettings=z.infer<typeof SkillWorkshopSettings>;
/** A change of some settings (no defaults: what is left out stays as it is). */
export const SkillWorkshopSettingsPatch=z.object({enabled:z.boolean(),minToolCalls:z.number().int().min(3).max(200),dailyLimit:z.number().int().min(1).max(50),staleDays:z.number().int().min(7).max(3650)}).partial().strict();
export const skillWorkshopDefaults:SkillWorkshopSettings=SkillWorkshopSettings.parse({});

export const SkillDraft=z.object({
 id:z.string(),name:z.string().regex(skillNamePattern).max(64),description:z.string().max(1024),
 /** The whole SKILL.md (YAML frontmatter name/description, then the steps). */
 content:z.string().max(skillLimits.maxContentChars),
 /** sha256 of the normalised steps: the same procedure is never drafted twice. */
 hash:z.string(),
 state:SkillDraftState,
 /** The state before the last decision, so the owner can undo it (revert). */
 previousState:SkillDraftState.nullable().default(null),
 sourceRunId:z.string(),sourceSessionId:z.string(),toolCalls:z.number().int().min(0),model:z.string().nullable(),
 createdAt:z.string(),decidedAt:z.string().nullable().default(null),
 /** The Library skill version published when it was approved (Library versions are immutable and stay after a revert). */
 library:z.object({id:z.string(),hash:z.string(),version:z.number().int(),name:z.string()}).nullable().default(null),
 lastUsedAt:z.string().nullable().default(null),uses:z.number().int().min(0).default(0),
 /** Where it came from: drafted by the workshop, written or uploaded by the owner (도구·스킬 app), or imported from a folder on this Mac. */
 source:SkillSource.default('workshop'),
 /** An approved skill the owner switched off is kept but not offered to the agent. */
 enabled:z.boolean().default(true),
 /** The SKILL.md it was imported from (owner display only; the agent never sees it). */
 origin:z.string().max(4096).nullable().default(null),
}).strict();
export type SkillDraft=z.infer<typeof SkillDraft>;

export const SkillWorkshopOutcome=z.enum(['drafted','not_reusable','duplicate','limit','failed']);
export const SkillWorkshopConsidered=z.object({runId:z.string(),sessionId:z.string(),at:z.string(),toolCalls:z.number().int(),outcome:SkillWorkshopOutcome,detail:z.string().max(300).nullable().default(null)}).strict();
export type SkillWorkshopConsidered=z.infer<typeof SkillWorkshopConsidered>;

export const SkillDraftView=SkillDraft.extend({
 /** Approved, and not read by the agent for `staleDays` (counted from approval when never read): a clean-up candidate. */
 stale:z.boolean(),
});
export type SkillDraftView=z.infer<typeof SkillDraftView>;
export const SkillWorkshopView=z.object({
 settings:SkillWorkshopSettings,
 items:z.array(SkillDraftView),
 today:z.object({created:z.number().int(),limit:z.number().int()}),
 recent:z.array(SkillWorkshopConsidered),
 /** Whether approval also publishes into the Library (false on installs without the Library service). */
 library:z.boolean(),
});
export type SkillWorkshopView=z.infer<typeof SkillWorkshopView>;

/*
 * Skills the owner adds directly (도구·스킬 app, apps/control/src/skill-import.ts): written or uploaded SKILL.md, or imported from a
 * folder on this Mac. They are stored approved (source manual/import), published to the Library and offered to the agent through
 * skill_read like approved workshop skills. Owner-only routes: POST /api/skills, PUT/PATCH /api/skills/:id, POST /api/skills/scan,
 * POST /api/skills/import (deletion: DELETE /api/skill-workshop/:id).
 */
/** A new skill: either `content` (a whole SKILL.md with frontmatter name/description) or name + description + body. */
export const SkillManualInput=z.object({
 name:z.string().trim().max(skillLimits.maxNameLength).optional(),
 description:z.string().trim().max(skillLimits.maxDescriptionChars).optional(),
 body:z.string().max(skillLimits.maxContentChars).optional(),
 content:z.string().max(skillLimits.maxContentChars).optional(),
 /** A skill of the same name is replaced (a new version) instead of refused; only skills the owner added or imported are replaced. */
 replace:z.boolean().default(false),
}).strict();
export type SkillManualInput=z.input<typeof SkillManualInput>;
/** A change of a skill's description and steps (the name stays). */
export const SkillEditInput=z.object({description:z.string().trim().min(1).max(skillLimits.maxDescriptionChars).optional(),body:z.string().max(skillLimits.maxContentChars).optional(),content:z.string().max(skillLimits.maxContentChars).optional()}).strict();
export const SkillEnabledInput=z.object({enabled:z.boolean()}).strict();
export const SkillScanInput=z.object({path:z.string().trim().min(1).max(4096)}).strict();
export const SkillScanItem=z.object({
 /** SKILL.md path relative to the scanned folder. */
 path:z.string(),
 name:z.string(),description:z.string(),size:z.number().int().nonnegative(),
 /** A skill of this name already exists (import replaces it only with overwrite, and only one the owner added or imported). */
 exists:z.boolean(),
 /** Why it cannot be imported, or null. */
 problem:z.string().nullable(),
}).strict();
export type SkillScanItem=z.infer<typeof SkillScanItem>;
export const SkillScanResult=z.object({root:z.string(),items:z.array(SkillScanItem),truncated:z.boolean()}).strict();
export type SkillScanResult=z.infer<typeof SkillScanResult>;
export const SkillImportInput=z.object({path:z.string().trim().min(1).max(4096),items:z.array(z.string().min(1).max(4096)).min(1).max(skillLimits.maxScanResults),overwrite:z.boolean().default(false)}).strict();
export type SkillImportInput=z.input<typeof SkillImportInput>;
export const SkillImportResult=z.object({imported:z.array(z.object({path:z.string(),name:z.string(),replaced:z.boolean()})),skipped:z.array(z.object({path:z.string(),reason:z.string()}))}).strict();
export type SkillImportResult=z.infer<typeof SkillImportResult>;
