import {z} from 'zod';
import {NativeEffort,NativeTier} from './native-agent.ts';

/*
 * The owner CLI's model tiers (`/models` and Ctrl+P of the agent TUI) and its background work list (← ← of the TUI). Local CLI token
 * only; agents never reach these routes (agent-route-policy.ts: deny). No account e-mail, key or token is ever carried.
 *   GET  /api/cli/model-tiers              CliModelTiers
 *   PUT  /api/cli/model-tiers/:tier        CliModelTierChange → CliModelTiers
 *   POST /api/cli/model-providers/:key/refresh  → CliModelTiers (that provider's model lists read again)
 *   GET  /api/cli/stats?range=24h          CliUsageStats
 *   GET  /api/cli/tasks                    CliTasks
 */

/** One model a tier can use: `provider` is the provider group's key, `connectionId` the account a pick starts from. */
export const CliTierModel=z.object({provider:z.string().max(200),providerName:z.string().max(200),connectionId:z.string().max(200),model:z.string().max(256),name:z.string().max(256).nullable(),
 billing:z.enum(['subscription','api']),efforts:z.array(NativeEffort).max(12),
 /** Why it cannot serve now (quota, sign-in, refused by the account), else null. */
 problem:z.string().max(300).nullable()});
export type CliTierModel=z.infer<typeof CliTierModel>;
export const CliModelTier=z.object({tier:NativeTier,
 /** What the tier uses now: the owner's choice, or the automatic one (`auto` true). Null: no connected model fits. */
 main:CliTierModel.nullable(),fallbacks:z.array(CliTierModel).max(11),auto:z.boolean(),
 effort:NativeEffort,defaultEffort:NativeEffort});
export type CliModelTier=z.infer<typeof CliModelTier>;
export const CliModelProvider=z.object({key:z.string().max(200),name:z.string().max(200),accounts:z.number().int().nonnegative(),refreshable:z.boolean(),
 /** When the lists were last read by a refresh in this Control, or null. */
 refreshedAt:z.string().nullable(),quota:z.array(z.object({account:z.number().int().positive(),window:z.string(),remaining:z.number().min(0).max(100),
  /** When it resets, in words, for a window of a stored reading (stored-quota.ts). */reset:z.string().max(100).optional()})).optional(),
 /** What an account's stored reading says about itself: how old it is, or why there is none. */
 quotaNotes:z.array(z.object({account:z.number().int().positive(),text:z.string().max(400)})).optional(),problem:z.string().max(300).nullable(),models:z.array(CliTierModel.extend({tier:NativeTier.nullable()})).max(500)});
export type CliModelProvider=z.infer<typeof CliModelProvider>;
export const CliModelTiers=z.object({tiers:z.array(CliModelTier).max(8),providers:z.array(CliModelProvider).max(50)});
export type CliModelTiers=z.infer<typeof CliModelTiers>;
const choice=z.object({connectionId:z.string().min(1).max(200),model:z.string().min(1).max(256)}).strict();
/** `main` null: back to the automatic choice (then `fallbacks` must be empty). Absent fields stay as they are. */
export const CliModelTierChange=z.object({main:choice.nullable().optional(),fallbacks:z.array(choice).max(11).optional(),effort:NativeEffort.optional()}).strict();
export type CliModelTierChange=z.infer<typeof CliModelTierChange>;

/** A sub-agent or background job of any conversation of this AgentOS. */
export const CliTask=z.object({id:z.string().max(300),kind:z.enum(['agent','job']),state:z.enum(['queued','running','blocked','succeeded','failed','cancelled']),title:z.string().max(300),
 /** The conversation it belongs to (its main session) and, for an agent, its own session. */
 sessionId:z.string().max(100),sessionTitle:z.string().max(300),childSessionId:z.string().max(100).nullable(),runId:z.string().max(100).nullable(),
 model:z.string().max(256).nullable(),startedAt:z.string().nullable(),finishedAt:z.string().nullable(),detail:z.string().max(400).nullable(),
 /** A running job: why it does not go on, and the end of its output (a newer Control sends them). */waitsFor:z.string().max(300).nullable().optional(),output:z.string().max(2000).nullable().optional()});
export type CliTask=z.infer<typeof CliTask>;
export const CliTasks=z.object({items:z.array(CliTask).max(200)});
export type CliTasks=z.infer<typeof CliTasks>;

export const CliUsageRange=z.enum(['1h','24h','7d','30d','all']);
export type CliUsageRange=z.infer<typeof CliUsageRange>;
const count=z.number().int().nonnegative();
const usage=z.object({requests:count,failed:count,tokens:count,cost:z.number().nonnegative().nullable(),unpriced:count,included:count,unknown:count,share:z.number().min(0).max(100)});
const group=usage.extend({name:z.string()});
export const CliToolUsage=z.object({name:z.string(),calls:count,failed:count,totalMs:z.number().nonnegative(),averageMs:z.number().nonnegative().nullable(),share:z.number().min(0).max(100)});
export type CliToolUsage=z.infer<typeof CliToolUsage>;
export const CliUsageStats=z.object({range:CliUsageRange,totals:usage,models:z.array(group),providers:z.array(group),accountKinds:z.array(group),tools:z.array(CliToolUsage),toolsTruncated:z.boolean(),toolsProblem:z.string().nullable()});
export type CliUsageStats=z.infer<typeof CliUsageStats>;
