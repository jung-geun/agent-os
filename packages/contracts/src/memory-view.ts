import {z} from 'zod';

/** Read-only owner presentation. No summary generation or model invocation is implied. */
export const OwnerMemoryItem = z.object({
  memory_id:z.string(),text:z.string(),revision:z.string(),created_by:z.string(),
  // Absent on a cached record: its expiration has not been checked.
  expiration_date:z.iso.date().nullable().optional(),expired:z.boolean().optional(),
}).strict();
export const OwnerMemoryOverview = z.object({
  source:z.enum(['live','cached']),
  state:z.enum(['ready','unconfigured','unavailable']),
  completeness:z.enum(['complete','partial']),
  limit:z.literal(1000),capped:z.boolean(),
  // Null means the upstream cannot establish the total, not that there are no memories.
  total:z.number().int().nonnegative().nullable(),
  excluded_count:z.number().int().nonnegative(),
  unconfirmed_count:z.number().int().nonnegative(),
  pending_operation_count:z.number().int().nonnegative(),
  results:z.array(OwnerMemoryItem),
}).strict();
export type OwnerMemoryOverview = z.infer<typeof OwnerMemoryOverview>;

/** Main-managed memory links: a sub-agent reads or proposes only through an active, expiring grant. */
export const KnowledgeGrantPermission = z.enum(['read','propose']);
export const KnowledgeGrantInput = z.object({
  agent_id:z.uuid(),record_id:z.string().min(1).max(200).optional(),path_prefix:z.string().min(1).max(1024).optional(),
  permissions:z.array(KnowledgeGrantPermission).min(1).max(2).refine(items => new Set(items).size === items.length,'Duplicate permission'),
  expires_at:z.iso.datetime({offset:true}),
}).strict().refine(value => (value.record_id === undefined) !== (value.path_prefix === undefined),'Exactly one of record_id or path_prefix is required');
export const KnowledgeGrantView = z.object({
  id:z.uuid(),agent_id:z.uuid(),agent_name:z.string().nullable(),record_id:z.string().nullable(),path_prefix:z.string().nullable(),
  permissions:z.array(KnowledgeGrantPermission),grantor:z.string(),created_at:z.iso.datetime({offset:true}),expires_at:z.iso.datetime({offset:true}),
  revoked_at:z.iso.datetime({offset:true}).nullable(),revoked_by:z.string().nullable(),state:z.enum(['active','expired','revoked']),
}).strict();
export type KnowledgeGrantView = z.infer<typeof KnowledgeGrantView>;
export const KnowledgeGrantList = z.object({items:z.array(KnowledgeGrantView),limit:z.literal(500),capped:z.boolean()}).strict();
/** Main memory manager tool actions (standalone `agent_os_memory`, capability memory:manage). The actor is always server-derived. */
export const MemoryAgentAction = z.discriminatedUnion('action',[
  z.object({action:z.literal('index')}).strict(),
  z.object({action:z.literal('log'),before:z.string().max(400).optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),
  z.object({action:z.literal('lint')}).strict(),
  z.object({action:z.literal('search'),query:z.string().min(1).max(4000),limit:z.number().int().min(1).max(50).optional()}).strict(),
  z.object({action:z.literal('read'),id:z.string().min(1).max(200)}).strict(),
  z.object({action:z.literal('links'),agent_id:z.uuid().optional(),state:z.enum(['active','all']).optional()}).strict(),
  z.object({action:z.literal('link'),agent_id:z.uuid(),record_id:z.string().min(1).max(200).optional(),path_prefix:z.string().min(1).max(1024).optional(),permissions:z.array(KnowledgeGrantPermission).min(1).max(2),expires_at:z.iso.datetime({offset:true})}).strict(),
  z.object({action:z.literal('unlink'),grant_id:z.uuid()}).strict(),
  z.object({action:z.literal('proposals'),state:z.enum(['pending','promoting','promoted','rejected']).optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),
  // The standalone request envelope is 16 KiB: a merged body over 4,000 characters (≤12 KiB UTF-8) must go through the HTTP promote route.
  z.object({action:z.literal('promote'),proposal_id:z.uuid(),title:z.string().min(1).max(500).optional(),body:z.string().max(4000).optional()}).strict(),
  z.object({action:z.literal('reject'),proposal_id:z.uuid(),reason:z.string().max(2000).optional()}).strict(),
]);
export type MemoryAgentAction = z.infer<typeof MemoryAgentAction>;
export const memoryAgentMutations = ['link','unlink','promote','reject'] as const;
export type KnowledgeGrantList = z.infer<typeof KnowledgeGrantList>;

/** Derived from DB records on every request; never a materialized, separately editable index.md. */
export const WikiIndexPage = z.object({
  id:z.string(),path:z.string(),title:z.string(),category:z.string(),
  // Extractive: the first body line of the page itself, truncated; never model-generated.
  summary:z.string(),updated_at:z.string().nullable(),links_out:z.number().int().nonnegative(),links_in:z.number().int().nonnegative(),
}).strict();
export type WikiIndexPage = z.infer<typeof WikiIndexPage>;
export const WikiIndex = z.object({
  format:z.literal('derived'),materialized:z.literal(false),generated_at:z.iso.datetime({offset:true}),reconciliation_generation:z.number().int().nonnegative(),
  categories:z.array(z.object({category:z.string(),count:z.number().int().nonnegative(),pages:z.array(WikiIndexPage)}).strict()),
  page_count:z.number().int().nonnegative(),relation_count:z.number().int().nonnegative(),limit:z.literal(2000),capped:z.boolean(),
}).strict();
export type WikiIndex = z.infer<typeof WikiIndex>;
export const WikiActor = z.enum(['owner','main','subagent','external','unknown']);
export const WikiLogEntry = z.object({
  key:z.string(),at:z.string(),kind:z.enum(['publication','proposal','promotion','rejection','grant','revocation']),
  actor:WikiActor,agent_id:z.string().nullable(),agent_name:z.string().nullable(),
  subject:z.string(),record_id:z.string().nullable(),path:z.string().nullable(),state:z.string().nullable(),
}).strict();
export type WikiLogEntry = z.infer<typeof WikiLogEntry>;
export const WikiLog = z.object({items:z.array(WikiLogEntry),next_before:z.string().optional(),limit:z.number().int().positive()}).strict();
export type WikiLog = z.infer<typeof WikiLog>;
export const WikiLintCategory = z.enum(['broken_link','orphan_relation','orphan_page','lineage','invalid_source','source_changed','stale_page']);
export const WikiLintItem = z.object({category:WikiLintCategory,code:z.string(),path:z.string().nullable(),record_id:z.string().nullable(),detail:z.string().nullable()}).strict();
export type WikiLintItem = z.infer<typeof WikiLintItem>;
export const WikiLint = z.object({
  generated_at:z.iso.datetime({offset:true}),vault_state:z.string(),reconciliation_generation:z.number().int().nonnegative(),reconciliation_completed_at:z.string().nullable(),
  counts:z.record(WikiLintCategory,z.number().int().nonnegative()),items:z.array(WikiLintItem),limit:z.literal(1000),capped:z.boolean(),stale_after_days:z.literal(180),
  // Pages without a trustworthy managed timestamp (external notes): their age is unknown, not fresh.
  stale_unknown_count:z.number().int().nonnegative(),
}).strict();
export type WikiLint = z.infer<typeof WikiLint>;
/** Owner-only memory window: the Main memory as a wiki. Per-agent private scratch is never part of it. */
export const OwnerWikiOverview = z.object({
  index:WikiIndex,lint:WikiLint,links:KnowledgeGrantList,
  proposals:z.object({pending:z.number().int().nonnegative(),promoting:z.number().int().nonnegative()}).strict(),
}).strict();
export type OwnerWikiOverview = z.infer<typeof OwnerWikiOverview>;
