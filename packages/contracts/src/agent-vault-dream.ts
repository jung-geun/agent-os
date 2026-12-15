import {z} from 'zod';

/*
 * Memory tidying ("dreaming", apps/control/src/agent-vault-dream.ts): once a day, at `hour` (the machine's local time), the day's
 * work journal and recent durable notes of Agent Vault are read; a light pass finds duplicates and contradictions and summarises,
 * a deep pass writes a diary document (projects/agentos-agent/wiki/dream/YYYY-MM-DD.md) and keeps changed facts as new durable
 * notes that say which memory:<id> they replace. Nothing is ever edited or deleted. Owner-only routes: GET /api/agent-vault/dream,
 * POST /api/agent-vault/dream/run, PUT /api/agent-vault/dream/settings.
 */
export const DreamSettings=z.object({
 enabled:z.boolean().default(false),
 /** Local hour of the day (0–23) the daily run starts. */
 hour:z.number().int().min(0).max(23).default(4),
}).strict();
export type DreamSettings=z.infer<typeof DreamSettings>;
/** A change of some settings (no defaults: what is left out stays as it is). */
export const DreamSettingsPatch=z.object({enabled:z.boolean(),hour:z.number().int().min(0).max(23)}).partial().strict();
export const dreamDefaults:DreamSettings=DreamSettings.parse({});

export const DreamPair=z.object({refs:z.array(z.string()).min(2).max(6),note:z.string().max(400)}).strict();
export const DreamResult=z.object({
 id:z.string(),trigger:z.enum(['schedule','manual']),day:z.string(),
 startedAt:z.string(),finishedAt:z.string().nullable(),
 state:z.enum(['running','succeeded','skipped','failed']),detail:z.string().max(1000).nullable(),
 counts:z.object({logs:z.number().int(),knowledge:z.number().int()}),
 light:z.object({summary:z.string().max(2000),duplicates:z.array(DreamPair),contradictions:z.array(DreamPair)}),
 /** The diary document written by the deep pass, or null. */
 diary:z.string().nullable(),
 /** New durable notes, each replacing an older one. */
 replacements:z.array(z.object({ref:z.string(),replaces:z.string(),title:z.string()})),
 model:z.string().nullable(),
}).strict();
export type DreamResult=z.infer<typeof DreamResult>;
export const DreamStatus=z.object({
 settings:DreamSettings,
 /** Whether Agent Vault is installed (without it nothing runs). */
 available:z.boolean(),
 running:z.boolean(),
 last:DreamResult.nullable(),
 history:z.array(DreamResult),
 /** When the next scheduled run is due (when enabled), ISO. */
 nextRunAt:z.string().nullable(),
});
export type DreamStatus=z.infer<typeof DreamStatus>;
