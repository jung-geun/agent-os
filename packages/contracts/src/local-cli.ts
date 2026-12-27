import {z} from 'zod';
import {EditionInfo} from './edition.ts';

/*
 * The local owner CLI (`agentos`, scripts/agentos.ts) and the Control routes it calls (apps/control/src/cli-routes.ts).
 *
 * Authentication: a random token Control writes on every start to <home>/private/cli-owner-token (0600, owner-only directory), sent as
 * `Authorization: Bearer aos_cli_…` and accepted only on /api/cli/* over a direct loopback connection (no proxy headers, no browser
 * Origin, a loopback Host). See cli-routes.ts for the reasoning.
 */
export const cliTokenFile='cli-owner-token';
export const cliTokenPrefix='aos_cli_';
export const CliToken=z.string().regex(/^aos_cli_[A-Za-z0-9_-]{43}$/);

/** What the TUI home screen shows about the agent, Discord, model connections and upgrades. Never a secret value. */
export const CliOverview=z.object({
 agent:z.object({enabled:z.boolean(),connectionId:z.string().nullable(),model:z.string().nullable(),blocker:z.string().nullable(),
  memory:z.object({state:z.string(),detail:z.string()})}),
 discord:z.object({enabled:z.boolean(),tokenSet:z.boolean(),state:z.string(),botName:z.string().nullable(),error:z.string().nullable(),warning:z.string().nullable()}).nullable(),
 models:z.array(z.object({id:z.string(),label:z.string(),providerId:z.string(),status:z.string(),models:z.number().int()})),
 /** Which sandbox the agent's exec runs under (native-exec-sandbox.ts); missing from older Controls. */
 diskScan:z.object({configured:z.enum(['ts','rust']),warning:z.boolean(),summary:z.string()}).optional(),
 execSandbox:z.object({mode:z.string(),active:z.string(),summary:z.string(),hint:z.string().nullable()}).nullable().optional(),
 /** Which AgentOS edition Control runs as (edition.ts) and its one-line label; missing from older Controls. */
 edition:EditionInfo.extend({label:z.string()}).optional(),
 upgrade:z.object({busy:z.boolean(),
  items:z.array(z.object({id:z.string(),state:z.string(),summary:z.string(),createdAt:z.string(),message:z.string().nullable()})),
  // Release-bundle installs: the installed version and the last `agentos update` (null: a source install, or no state file yet).
  package:z.object({current:z.string().nullable(),last:z.object({at:z.string(),from:z.string().nullable(),to:z.string().nullable(),outcome:z.string(),error:z.string().nullable()}).nullable()}).nullable().optional(),
  releases:z.object({auto:z.boolean(),installedVersion:z.string().nullable(),latestTag:z.string().nullable(),lastCheckAt:z.string().nullable(),lastResult:z.string().nullable()}).nullable()}),
});
export type CliOverview=z.infer<typeof CliOverview>;

export const CliSettingEntry=z.object({key:z.string(),group:z.string(),description:z.string(),values:z.string(),who:z.enum(['manager','owner']),
 /** Some values of this setting can lock someone out or stop work: the server asks for confirm (409 confirmation_required). */
 guarded:z.boolean(),value:z.unknown(),readable:z.boolean()});
export type CliSettingEntry=z.infer<typeof CliSettingEntry>;
export const CliSettings=z.object({items:z.array(CliSettingEntry),secrets:z.array(z.object({key:z.string(),state:z.string()}))});
export type CliSettings=z.infer<typeof CliSettings>;
export const CliSettingChange=z.object({value:z.unknown(),reason:z.string().trim().min(1).max(500).default('agentos CLI에서 설치 소유자가 변경'),confirm:z.boolean().optional()}).strict();
export const CliSettingResult=z.object({key:z.string(),old:z.unknown(),new:z.unknown(),changed:z.boolean(),message:z.string()});
export type CliSettingResult=z.infer<typeof CliSettingResult>;
