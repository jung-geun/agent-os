import {z} from 'zod';

/**
 * Owner-managed library marketplace sources. Upstream formats are verified against primary docs:
 * - Claude Code: `.claude-plugin/marketplace.json` + `.claude-plugin/plugin.json` (code.claude.com/docs/en/plugins/marketplace-reference, plugins-reference)
 * - Codex: `.agents/plugins/marketplace.json` (or legacy `.claude-plugin/marketplace.json`), root `plugin.json` or `.codex-plugin/plugin.json`, `<name>/SKILL.md` skill folders (developers.openai.com/codex/plugins/build, /codex/skills)
 * - Pi: package.json `pi` manifest or conventional extensions/skills/prompts/themes directories (earendil-works/pi packages.md); npm registry `/-/v1/search` for remote package indexes (npm/registry REGISTRY-API.md)
 * Upstream manifests ignore unknown keys, so their schemas are loose; AgentOS output schemas are strict.
 */
export const MarketplaceKind=z.enum(['claude-code','codex','pi']);
export type MarketplaceKind=z.infer<typeof MarketplaceKind>;
export const CatalogItemKind=z.enum(['skill','prompt','tool','agent_template','extension','plugin']);
export type CatalogItemKind=z.infer<typeof CatalogItemKind>;
export const MarketplaceHealth=z.enum(['unchecked','ok','stale','unreachable','invalid','digest_changed','unsupported']);
export type MarketplaceHealth=z.infer<typeof MarketplaceHealth>;
export const LibraryResourceKind=z.enum(['tool','skill','prompt','agent_template']);
/** Days after the last successful sync before an otherwise healthy source is reported stale. */
export const MARKETPLACE_STALE_DAYS=7;

const Digest=z.string().regex(/^[a-f0-9]{64}$/);
const Iso=z.iso.datetime({offset:true});
export const MarketplaceLocation=z.discriminatedUnion('type',[
 z.object({type:z.literal('local'),path:z.string().min(2).max(1024).startsWith('/')}).strict(),
 z.object({type:z.literal('remote'),url:z.string().min(9).max(2048)}).strict(),
]);
export const MarketplaceSourceInput=z.object({kind:MarketplaceKind,label:z.string().trim().min(1).max(100).optional(),location:MarketplaceLocation}).strict();
export type MarketplaceSourceInput=z.infer<typeof MarketplaceSourceInput>;
/** Sync and health checks of a remote source contact the network only after explicit owner confirmation. */
export const MarketplaceNetworkConfirmation=z.object({confirmRemote:z.boolean().optional()}).strict();
export const MarketplaceSource=z.object({
 id:z.uuid(),kind:MarketplaceKind,label:z.string(),location:MarketplaceLocation,
 marketplaceName:z.string().nullable(),health:MarketplaceHealth,healthDetail:z.string().nullable(),
 lastSyncedAt:Iso.nullable(),lastCheckedAt:Iso.nullable(),catalogDigest:Digest.nullable(),
 // Null until the first successful sync: unknown, not zero.
 itemCount:z.number().int().nonnegative().nullable(),installedCount:z.number().int().nonnegative(),createdAt:Iso,
}).strict();
export type MarketplaceSource=z.infer<typeof MarketplaceSource>;
export const MarketplaceSourceList=z.object({items:z.array(MarketplaceSource)}).strict();
export const MarketplaceInstallState=z.object({
 resourceId:z.uuid(),contentHash:Digest,upstreamDigest:Digest,installedVersion:z.string().nullable(),state:z.enum(['installed','detached']),
}).strict();
export const MarketplaceItem=z.object({
 sourceId:z.uuid(),sourceKind:MarketplaceKind,sourceLabel:z.string(),itemKey:z.string().min(1).max(512),
 name:z.string(),kind:CatalogItemKind,plugin:z.string().nullable(),version:z.string().nullable(),digest:Digest,
 category:z.string().nullable(),description:z.string().nullable(),requiredPermissions:z.array(z.string()),
 installable:z.boolean(),installBlocker:z.string().nullable(),
 health:MarketplaceHealth,healthDetail:z.string().nullable(),lastCheckedAt:Iso.nullable(),syncedAt:Iso,
 installed:MarketplaceInstallState.nullable(),
}).strict();
export type MarketplaceItem=z.infer<typeof MarketplaceItem>;
export const MarketplaceFacet=z.object({value:z.string().nullable(),label:z.string(),count:z.number().int().nonnegative()}).strict();
export type MarketplaceFacet=z.infer<typeof MarketplaceFacet>;
const Facets=z.object({category:z.array(MarketplaceFacet),kind:z.array(MarketplaceFacet),source:z.array(MarketplaceFacet)}).strict();
/** An empty `category` selects uncategorized entries. */
export const MarketplaceItemQuery=z.object({source:z.uuid().optional(),q:z.string().max(200).optional(),kind:CatalogItemKind.optional(),category:z.string().max(200).optional()}).strict();
export const MarketplaceItemList=z.object({items:z.array(MarketplaceItem),truncated:z.boolean(),facets:Facets}).strict();
export type MarketplaceItemList=z.infer<typeof MarketplaceItemList>;
export const MarketplaceInstallInput=z.object({sourceId:z.uuid(),itemKey:z.string().min(1).max(512)}).strict();
export const MarketplaceInstallResult=z.object({resourceId:z.uuid(),contentHash:Digest,version:z.number().int().positive(),unchanged:z.boolean(),itemKey:z.string(),upstreamDigest:Digest}).strict();
export const MarketplaceDetachResult=z.object({resourceId:z.uuid(),state:z.literal('detached'),retained:z.literal(true),boundProfiles:z.number().int().nonnegative()}).strict();

/** `source` is `owner` for owner-authored resources, `removed` for imports whose source was deleted, or a marketplace source id. An empty `category` selects uncategorized resources. */
export const LibraryResourceQuery=z.object({q:z.string().max(200).optional(),kind:LibraryResourceKind.optional(),category:z.string().max(200).optional(),source:z.union([z.literal('owner'),z.literal('removed'),z.uuid()]).optional()}).strict();
export const LibraryResourceProvenance=z.object({
 sourceId:z.uuid().nullable(),sourceKind:MarketplaceKind,sourceLabel:z.string(),itemKey:z.string(),upstreamDigest:Digest,upstreamVersion:z.string().nullable(),
 installedAt:Iso,state:z.enum(['installed','detached']),
 // Null when the source was removed or the item is no longer catalogued: unknown, not current.
 updateAvailable:z.boolean().nullable(),
}).strict();
export const LibraryResourceEntry=z.object({
 id:z.uuid(),name:z.string(),kind:LibraryResourceKind,version:z.number().int().positive(),contentHash:Digest,location:z.enum(['sandbox','host','remote']).nullable(),
 requiredPermissions:z.array(z.string()),description:z.string().nullable(),category:z.string().nullable(),updatedAt:Iso,provenance:LibraryResourceProvenance.nullable(),
}).strict();
export type LibraryResourceEntry=z.infer<typeof LibraryResourceEntry>;
export const LibraryResourceList=z.object({items:z.array(LibraryResourceEntry),truncated:z.boolean(),facets:Facets}).strict();
export type LibraryResourceList=z.infer<typeof LibraryResourceList>;

// ---- Upstream manifest schemas (verified fields only; unknown keys are ignored as upstream does) ----
const UpstreamName=z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).refine(value=>!value.includes('..'),'Name cannot contain ..');
const PathList=z.union([z.string(),z.array(z.string())]);
const Owner=z.looseObject({name:z.string().min(1),email:z.string().optional(),url:z.string().optional()});
/** Claude Code plugin source: a relative path string or a typed object (github, url, git-subdir, npm, archive, command). */
export const ClaudePluginSource=z.union([z.string().min(1),z.looseObject({source:z.string().min(1)})]);
export const ClaudeMarketplaceEntry=z.looseObject({
 name:UpstreamName,source:ClaudePluginSource,description:z.string().optional(),version:z.string().optional(),
 category:z.string().optional(),tags:z.array(z.string()).optional(),keywords:z.array(z.string()).optional(),strict:z.boolean().optional(),displayName:z.string().optional(),
 skills:PathList.optional(),commands:z.unknown().optional(),agents:PathList.optional(),hooks:z.unknown().optional(),mcpServers:z.unknown().optional(),lspServers:z.unknown().optional(),outputStyles:PathList.optional(),
});
export const ClaudeMarketplaceManifest=z.looseObject({
 name:UpstreamName,owner:Owner,plugins:z.array(z.unknown()),description:z.string().optional(),version:z.string().optional(),
 metadata:z.looseObject({description:z.string().optional(),version:z.string().optional(),pluginRoot:z.string().optional()}).optional(),
});
export const ClaudeCommandEntry=z.looseObject({source:z.string().optional(),content:z.string().optional(),description:z.string().optional()}).refine(value=>(value.source===undefined)!==(value.content===undefined),'A command sets exactly one of source or content');
export const ClaudePluginManifest=z.looseObject({
 name:z.string().min(1).max(200).regex(/^[^\s@:/\\]+$/),version:z.string().optional(),description:z.string().optional(),displayName:z.string().optional(),keywords:z.array(z.string()).optional(),
 skills:PathList.optional(),commands:z.union([PathList,z.record(z.string(),ClaudeCommandEntry)]).optional(),agents:PathList.optional(),
 hooks:z.unknown().optional(),mcpServers:z.unknown().optional(),lspServers:z.unknown().optional(),outputStyles:PathList.optional(),workflows:PathList.optional(),
 experimental:z.looseObject({themes:PathList.optional(),monitors:z.unknown().optional()}).optional(),
});
/** Codex local plugin source: a `./` path string, `{source:'local',path}`, or git/npm objects that AgentOS does not fetch. */
export const CodexMarketplaceEntry=z.looseObject({
 name:UpstreamName,source:z.union([z.string().min(1),z.looseObject({source:z.string().min(1),path:z.string().optional()})]),
 policy:z.looseObject({installation:z.string().optional(),authentication:z.string().optional()}).optional(),category:z.string().optional(),
});
export const CodexMarketplaceManifest=z.looseObject({name:UpstreamName,interface:z.looseObject({displayName:z.string().optional()}).optional(),plugins:z.array(z.unknown())});
const CodexInterface=z.looseObject({displayName:z.string().optional(),shortDescription:z.string().optional(),category:z.string().optional()});
export const CodexPluginManifest=z.looseObject({
 name:z.string().min(1).max(200).regex(/^[^\s@:/\\]+$/),version:z.string().optional(),description:z.string().optional(),
 skills:PathList.optional(),hooks:z.unknown().optional(),apps:z.unknown().optional(),mcpServers:z.unknown().optional(),interface:CodexInterface.optional(),
 extensions:z.looseObject({'com.openai':z.looseObject({hooks:z.unknown().optional(),apps:z.unknown().optional(),interface:CodexInterface.optional()}).optional()}).optional(),
});
export const PiPackageManifest=z.looseObject({
 name:z.string().min(1).max(214),version:z.string().optional(),description:z.string().optional(),keywords:z.array(z.string()).optional(),
 pi:z.looseObject({extensions:z.array(z.string()).optional(),skills:z.array(z.string()).optional(),prompts:z.array(z.string()).optional(),themes:z.array(z.string()).optional()}).optional(),
});
export const NpmSearchResponse=z.looseObject({objects:z.array(z.looseObject({package:z.looseObject({name:z.string().min(1).max(214),version:z.string().optional(),description:z.string().optional(),keywords:z.array(z.string()).optional()})}))});
/** SKILL.md YAML frontmatter shared by Claude Code, Codex and Pi skills. */
export const SkillFrontmatter=z.looseObject({name:z.string().min(1).max(200),description:z.string().min(1).max(4000)});
/** Markdown frontmatter for commands, prompts and agent definitions: every field is optional upstream. */
export const MarkdownFrontmatter=z.looseObject({name:z.string().optional(),description:z.string().optional()});
