import {z} from 'zod';

/*
 * AgentOS-managed Agent Vault bundle (apps/control/src/agent-vault-updater.ts, docs/agent-vault.md): the skill
 * (github.com/jung-geun/agent-vault, package `agent-vault-skill`) lives in `<home>/tools/agent-vault`; AgentOS checks the newest GitHub
 * release once a day, installs or updates it from the tag archive (verified, smoke-tested in a scratch vault, swapped atomically, old
 * copies kept as `tools/agent-vault.backup-<version>`), and rolls back. Plus the 1.4/1.5 maintenance the owner runs from the Vault app:
 * re-embedding (`vault-cli memory embed`) and the wiki lint (MCP `tidy` with `wiki`). Owner-only routes under /api/agent-vault/update,
 * /api/agent-vault/embed and /api/agent-vault/wiki-lint; the CLI goes through /api/cli/agent-vault.
 */

/** off: never look; notify (default): check daily and tell the owner; apply: also install the new release by itself. */
export const AgentVaultAutoUpdate=z.enum(['off','notify','apply']);
export type AgentVaultAutoUpdate=z.infer<typeof AgentVaultAutoUpdate>;
export const AgentVaultUpdateSettings=z.object({autoUpdate:AgentVaultAutoUpdate.default('notify')}).strict();
export type AgentVaultUpdateSettings=z.infer<typeof AgentVaultUpdateSettings>;

/** A release tag such as `v1.5.0` (or `1.5.0`). */
export const agentVaultTagPattern=/^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,40})?$/;
export const AgentVaultUpdateRequest=z.object({
 tag:z.string().regex(agentVaultTagPattern).optional(),
 /** Install a version older than the installed one (rollback is the usual way back). */
 allowDowngrade:z.boolean().optional(),
 /** Reinstall the same version (e.g. to replace a hand-copied bundle with a verified one). */
 reinstall:z.boolean().optional(),
}).strict();
export type AgentVaultUpdateRequest=z.infer<typeof AgentVaultUpdateRequest>;

export const AgentVaultRelease=z.object({
 tag:z.string(),version:z.string(),publishedAt:z.string().nullable(),url:z.string().nullable(),
 /** The release notes (Markdown), shortened. */
 notes:z.string().max(8000),
}).strict();
export type AgentVaultRelease=z.infer<typeof AgentVaultRelease>;

/** What AgentOS wrote next to a bundle it installed (`.agentos-managed.json`). */
export const AgentVaultManaged=z.object({
 version:z.string(),tag:z.string().nullable(),commit:z.string().nullable(),sha256:z.string().nullable(),bytes:z.number().int().nullable(),
 source:z.string(),installedAt:z.string(),
}).strict();
export type AgentVaultManaged=z.infer<typeof AgentVaultManaged>;

export const AgentVaultUpdateJob=z.object({
 id:z.string(),kind:z.enum(['install','update','rollback']),
 state:z.enum(['running','succeeded','failed','rolled-back']),
 /** The step in progress or the last one reached. */
 step:z.string(),
 startedAt:z.string(),finishedAt:z.string().nullable(),
 from:z.string().nullable(),to:z.string().nullable(),
 detail:z.string().max(2000).nullable(),
 archive:z.object({sha256:z.string(),bytes:z.number().int(),commit:z.string().nullable(),source:z.string()}).strict().nullable(),
 trigger:z.enum(['owner','cli','auto']),
}).strict();
export type AgentVaultUpdateJob=z.infer<typeof AgentVaultUpdateJob>;

export const AgentVaultBackup=z.object({name:z.string(),version:z.string().nullable(),createdAt:z.string().nullable()}).strict();
export type AgentVaultBackup=z.infer<typeof AgentVaultBackup>;

export const AgentVaultUpdateStatus=z.object({
 /** `<home>/tools/agent-vault`, the folder AgentOS manages. */
 installed:z.object({
  path:z.string(),found:z.boolean(),version:z.string().nullable(),
  /** Installed (and verified) by AgentOS; false for a hand-copied bundle. */
  managed:AgentVaultManaged.nullable(),
 }).strict(),
 /** The bundle the running vault uses and the version its MCP server reported (null before the first call or without a vault). */
 active:z.object({path:z.string().nullable(),version:z.string().nullable(),managedFolder:z.boolean()}).strict(),
 latest:AgentVaultRelease.nullable(),checkedAt:z.string().nullable(),checkError:z.string().nullable(),
 updateAvailable:z.boolean(),
 settings:AgentVaultUpdateSettings,
 job:AgentVaultUpdateJob.nullable(),
 history:z.array(AgentVaultUpdateJob),
 backups:z.array(AgentVaultBackup),
 /** A bundle was installed while Control had none: switch the Agent Vault plugin off and on (or restart Control) to use it. */
 restartNeeded:z.boolean(),
 /** Things to do after this version arrived (re-embedding, …). */
 notes:z.array(z.string()),
}).strict();
export type AgentVaultUpdateStatus=z.infer<typeof AgentVaultUpdateStatus>;

/** The embedding side of the vault as the skill's `stats` reports it for the default project (plus global memory). */
export const AgentVaultEmbedding=z.object({
 provider:z.string(),available:z.boolean(),model:z.string().nullable(),endpoint:z.string().nullable(),
 coverage:z.object({embedded:z.number().int(),total:z.number().int()}).strict(),
 reason:z.string().nullable(),
}).strict();
export type AgentVaultEmbedding=z.infer<typeof AgentVaultEmbedding>;

export const AgentVaultEmbedJob=z.object({
 id:z.string(),state:z.enum(['running','succeeded','failed']),startedAt:z.string(),finishedAt:z.string().nullable(),
 model:z.string().nullable(),
 scopes:z.object({done:z.number().int(),total:z.number().int()}).strict(),
 /** The scope being embedded (`global` or a project id). */
 current:z.string().nullable(),
 embedded:z.number().int(),remaining:z.number().int(),
 detail:z.string().max(2000).nullable(),
}).strict();
export type AgentVaultEmbedJob=z.infer<typeof AgentVaultEmbedJob>;

/** Agent Vault 1.5.0's Neural Engine embedding server (integrations/coreai-embed, macOS 27+ on Apple silicon). AgentOS only advises. */
export const AgentVaultNeuralEngine=z.object({
 supported:z.boolean(),active:z.boolean(),
 /** What the owner can do, or null. */
 hint:z.string().nullable(),
}).strict();
export type AgentVaultNeuralEngine=z.infer<typeof AgentVaultNeuralEngine>;
export const AgentVaultEmbedStatus=z.object({
 embedding:AgentVaultEmbedding.nullable(),job:AgentVaultEmbedJob.nullable(),neuralEngine:AgentVaultNeuralEngine,
 /** Running and stored vectors (from the skill's diagnose `vectors` check), or null. */
 vectors:z.string().nullable(),
}).strict();
export type AgentVaultEmbedStatus=z.infer<typeof AgentVaultEmbedStatus>;

export const AgentVaultWikiLintItem=z.object({note:z.string(),line:z.number().int().nullable(),detail:z.string()}).strict();
export const AgentVaultWikiLint=z.object({
 auditedAt:z.string(),
 scope:z.object({notes:z.number().int(),roots:z.array(z.string()),project:z.string().nullable()}).strict(),
 counts:z.object({error:z.number().int(),warn:z.number().int(),info:z.number().int()}).strict(),
 checks:z.array(z.object({id:z.string(),severity:z.enum(['error','warn','info']),total:z.number().int(),items:z.array(AgentVaultWikiLintItem)}).strict()),
 links:z.object({broken:z.number().int(),fixable:z.number().int()}).strict(),
}).strict();
export type AgentVaultWikiLint=z.infer<typeof AgentVaultWikiLint>;
export const AgentVaultWikiLintStatus=z.object({last:AgentVaultWikiLint.nullable(),supported:z.boolean()}).strict();
export type AgentVaultWikiLintStatus=z.infer<typeof AgentVaultWikiLintStatus>;
