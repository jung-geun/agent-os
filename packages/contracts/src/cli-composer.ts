import {z} from 'zod';

/*
 * GET /api/cli/composer-status (cli-composer-routes.ts; the TUI treats a 404 of an older Control as absent): what the agent TUI shows around its input — the status bar
 * above it (connected providers, quota, context) and the information line below it (model, effort, git branch, work folder, mode).
 * Every part is optional: a part Control could not read in time is absent (or null) and the TUI leaves that piece out. The object is
 * not strict, so a field a newer Control adds does not break an older CLI. No account names (mostly e-mail addresses) are carried:
 * a provider is named by its service and plan only.
 */

const count=z.number().int().nonnegative();
export const CliComposerProvider=z.object({
 key:z.string().max(200),
 /** "Claude", "ChatGPT": the service. */
 name:z.string().max(200),
 /** "Max 20x", "Plus": the plan of its only account, or null (several accounts, an API key, or a plan the sign-in does not tell). */
 plan:z.string().max(100).nullable(),
 accounts:count,
 /** A subscription sign-in (false: an API key, billed per use). */
 subscription:z.boolean(),
 /** The provider the conversation's model runs on. */
 current:z.boolean(),
});
export type CliComposerProvider=z.infer<typeof CliComposerProvider>;
/** One quota window: "5h" or "7d", how much of it is used and when it resets (epoch seconds). */
export const CliComposerWindow=z.object({label:z.string().max(40),usedPercent:z.number().min(0).max(100),resetsAt:z.number().nullable()});
export type CliComposerWindow=z.infer<typeof CliComposerWindow>;
export const CliComposerStatus=z.object({
 generatedAt:z.string(),
 providers:z.array(CliComposerProvider).max(50).nullish(),
 /**
  * The quota of the account the conversation's model runs on: a subscription's windows, or for an API key what its requests of the
  * last 24 hours cost (USD at list prices). Absent when neither is known.
  */
 quota:z.object({subscription:z.boolean(),windows:z.array(CliComposerWindow).max(12),cost24h:z.number().nonnegative().nullable()}).nullish(),
 /** Tokens the next request carries, the model's window, and where automatic compaction starts (`auto` false: it is switched off). */
 context:z.object({tokens:count,window:count,compactAtTokens:count,auto:z.boolean()}).nullish(),
 /** The model the conversation's next run uses and the effort it really gets (null: the model takes none). */
 model:z.object({id:z.string().max(256),name:z.string().max(256).nullable(),effort:z.string().max(40).nullable()}).nullish(),
 /** The repository the work folder is in; a count is null when `git status` did not answer in time. */
 git:z.object({branch:z.string().max(255),detached:z.boolean(),dirty:count.nullable(),untracked:count.nullable(),ahead:count.nullable(),behind:count.nullable()}).nullish(),
 /** The agent's work folder, and the home directory of the account Control runs as (to shorten the path to ~/…). */
 workspace:z.object({root:z.string().max(4096),home:z.string().max(4096).nullable()}).nullish(),
 /** The conversation's tool permission mode. */
 mode:z.string().max(40).nullish(),
 /** When the conversation was opened, and what its model requests cost so far (USD at list prices; `billed` false: a subscription). */
 session:z.object({createdAt:z.string(),cost:z.number().nonnegative().nullable(),billed:z.boolean().nullable()}).nullish(),
});
export type CliComposerStatus=z.infer<typeof CliComposerStatus>;
