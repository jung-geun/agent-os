import {z} from 'zod';

/*
 * Agent Vault (the owner's `agent-vault` skill) as the AgentOS memory and knowledge base: what the owner-only routes under
 * /api/agent-vault accept and return. Every read and write goes through the skill's own MCP tools; nothing here describes a file.
 */

/** Where an entry lives: one vault project, the vault-wide (global/shared) area, or the owner's `user/` notes. */
export const AgentVaultSpace=z.enum(['project','global','user']);
export type AgentVaultSpace=z.infer<typeof AgentVaultSpace>;
/**
 * What an entry is. `knowledge` is a durable memory (immutable SQLite record), `note` a Markdown document of the knowledge base,
 * `log`/`worktree`/`handoff` journal entries of finished work.
 */
export const AgentVaultKind=z.enum(['knowledge','note','log','worktree','handoff']);
export type AgentVaultKind=z.infer<typeof AgentVaultKind>;
export const AgentVaultJournalKind=z.enum(['log','worktree','handoff']);
export const WorkJournalState=z.enum(['pending','done','ignored','dropped']);
export type WorkJournalState=z.infer<typeof WorkJournalState>;
export interface WorkJournalHousekeeping {checkedAt:string;counts:Record<WorkJournalState,number>;archived:number;scanned:number;hasMore:boolean}
/** A vault project id as the skill accepts it (kebab-case). */
export const AgentVaultProject=z.string().regex(/^[a-z0-9][a-z0-9-]*[a-z0-9]$/).max(80);
/** `memory:<id>` for a durable memory or journal entry, or a vault-relative Markdown path. */
export const AgentVaultRef=z.string().trim().min(1).max(500).refine(value=>/^(?:memory:)?\d{1,12}$/.test(value)||/^[^\0\\]+\.md$/i.test(value)&&!value.startsWith('/')&&!value.split('/').includes('..'),'memory:<번호> 또는 vault 안의 .md 경로여야 합니다.');
const Day=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const SearchMode=z.enum(['keyword','similar','regex']);
const Tags=z.array(z.string().trim().min(1).max(60).regex(/^[^\s,]+$/,'태그에는 공백이나 쉼표를 쓸 수 없습니다.')).max(20);

export const AgentVaultListQuery=z.object({
 space:AgentVaultSpace.default('project'),project:AgentVaultProject.optional(),kind:AgentVaultKind.default('knowledge'),
 query:z.string().trim().max(500).optional(),from:Day.optional(),to:Day.optional(),
 offset:z.coerce.number().int().min(0).max(100_000).default(0),limit:z.coerce.number().int().min(1).max(50).default(20),
}).strict();
export const AgentVaultJournalQuery=z.object({
 space:z.enum(['project','global']).default('project'),project:AgentVaultProject.optional(),kind:AgentVaultJournalKind.default('log'),
 view:z.enum(['active','archived','all']).default('active'),
 query:z.string().trim().max(500).optional(),from:Day.optional(),to:Day.optional(),week:z.string().regex(/^\d{4}-\d{2}$/).optional(),
 offset:z.coerce.number().int().min(0).max(100_000).default(0),limit:z.coerce.number().int().min(1).max(50).default(20),
}).strict();
export const AgentVaultReadQuery=z.object({ref:AgentVaultRef,space:z.enum(['project','global']).optional(),project:AgentVaultProject.optional()}).strict();
export const AgentVaultSearchQuery=z.object({
 q:z.string().trim().min(1).max(300),space:z.enum(['project','global','all']).default('all'),project:AgentVaultProject.optional(),
 kind:z.enum(['all','knowledge','log','note']).default('all'),mode:SearchMode.default('keyword'),limit:z.coerce.number().int().min(1).max(20).default(10),
}).strict();
export const AgentVaultLinksQuery=AgentVaultReadQuery;
export const AgentVaultCreate=z.object({
 kind:z.enum(['knowledge','note','log']),space:AgentVaultSpace.default('project'),project:AgentVaultProject.optional(),
 title:z.string().trim().min(1).max(200),content:z.string().trim().min(1).max(200_000),tags:Tags.optional(),
 /** Markdown documents only: the document type the skill records in its frontmatter. */
 docType:z.enum(['concept','spec','decision','report','project','reference']).optional(),
 /** Append a `관련:` line linking the most related existing notes (default true). The line is written once, with the new entry. */
 autoLink:z.boolean().optional(),
}).strict();
export const AgentVaultUpdate=z.object({
 ref:AgentVaultRef,mode:z.enum(['replace','append']).default('replace'),content:z.string().min(1).max(200_000),
 expectedHash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();
export const AgentVaultReconsider=z.object({
 ref:AgentVaultRef,space:z.enum(['project','global']).optional(),project:AgentVaultProject.optional(),
 feedback:z.string().trim().min(1).max(4000),trigger:z.enum(['user_correction','counterexample','external_evidence','outdated']).default('user_correction'),
}).strict();
export const AgentVaultImportApply=z.object({planId:z.string().regex(/^[a-f0-9]{16}$/)}).strict();

/** One entry in a list, a search result or the journal. */
export interface AgentVaultItem {
 ref:string;kind:AgentVaultKind;title:string;excerpt:string;date:string|null;
 space:AgentVaultSpace;project:string|null;tags:string[];status:string|null;
 workState?:WorkJournalState;
}
export interface AgentVaultPage {items:AgentVaultItem[];offset:number;limit:number;hasMore:boolean;total:number|null;truncated:boolean;nextOffset?:number}
export interface AgentVaultLink {target:string;ref:string|null;title:string|null}
export interface AgentVaultNote extends AgentVaultItem {
 content:string;truncated:boolean;totalChars:number|null;sha256:string|null;frontmatter:Record<string,string>;
 /** How the owner may change it through the skill: replace (with the hash), append only (`user/`), or not at all (durable records). */
 edit:'replace'|'append'|null;
 links:AgentVaultLink[];
 /** The newest entry that replaces this one (a correction), when the vault graph knows one. */
 replacedBy?:{ref:string;title:string;date:string|null;project:string|null};
}
export interface AgentVaultLinks {ref:string;title:string;outgoing:AgentVaultLink[];incoming:AgentVaultItem[];note:string}
export interface AgentVaultCounts {knowledge:number;log:number;worktree:number;handoff:number;documents:number}
export interface AgentVaultStatus {
 state:'ready'|'unavailable'|'missing';detail:string;
 bundle:{found:boolean;path:string|null;version:string|null};vaultPath:string|null;defaultProject:string;
 projects:{id:string;title:string|null;registered:boolean;counts:AgentVaultCounts}[];
 global:AgentVaultCounts;userDocuments:number;
 reviews:{pending:number;ready:number}|null;
 /** The skill's diagnose checks; `fix` is its suggested action (1.3+), when it gives one. */
 checks:{name:string;status:string;detail:string;fix?:string}[];
 capabilities:{delete:false;updateKnowledge:false;links:'wikilinks'};
 /** Embedding search of the default project and global memory (skill `stats`), when the vault answered. */
 embedding?:{provider:string;available:boolean;model:string|null;endpoint:string|null;coverage:{embedded:number;total:number};reason:string|null}|null;
}
export type AgentVaultImportAction='create'|'duplicate'|'credential'|'skipped';
export interface AgentVaultImportItem {
 key:string;source:'memory'|'knowledge';sourceId:string;title:string;hash:string;target:'knowledge'|'note';
 action:AgentVaultImportAction;reason:string|null;ref:string|null;
}
export interface AgentVaultImportPlan {
 planId:string;generatedAt:string;project:string;items:AgentVaultImportItem[];
 counts:Record<AgentVaultImportAction,number>;warnings:string[];
}
export interface AgentVaultImportResult {
 planId:string;items:(AgentVaultImportItem&{outcome:'created'|'duplicate'|'credential'|'skipped'|'failed';error:string|null})[];
 counts:{created:number;duplicate:number;credential:number;skipped:number;failed:number};
}

/*
 * The knowledge graph of the vault. Nodes are durable memories, journal entries and Markdown documents; edges are the explicit links
 * the skill keeps in the text (`[[wikilinks]]`, `memory:<id>` citations, `relation:: [[target]]` lines), `replaces memory:<id>`
 * corrections (and the skill's superseded-by field), and edges derived where no explicit link exists: a shared tag or textual
 * similarity (TF-IDF over titles and bodies). Derived edges are computed by AgentOS; the skill itself has no graph API.
 */
export const AgentVaultEdgeType=z.enum(['link','replaces','tag','similar']);
export type AgentVaultEdgeType=z.infer<typeof AgentVaultEdgeType>;
const csv=<T extends z.ZodTypeAny>(item:T)=>z.preprocess(value=>typeof value==='string'?value.split(',').map(part=>part.trim()).filter(Boolean):value,z.array(item).max(10));
export const AgentVaultGraphQuery=z.object({
 project:z.union([AgentVaultProject,z.literal('')]).optional(),kinds:csv(AgentVaultKind).optional(),edges:csv(AgentVaultEdgeType).optional(),
 minWeight:z.coerce.number().min(0).max(1).default(0),focus:AgentVaultRef.optional(),depth:z.coerce.number().int().min(1).max(3).default(2),
 limit:z.coerce.number().int().min(10).max(500).default(300),refresh:z.enum(['0','1']).optional(),
 /** `items` (default): the entries themselves. `projects`: one node per project (and the shared/user areas), no item nodes. */
 view:z.enum(['items','projects']).optional(),
 /** Only entries dated on or after this day (journal date, memory date, document `updated`); undated documents are left out. */
 since:Day.optional(),
}).strict();
export interface AgentVaultGraphNode {
 id:string;title:string;kind:AgentVaultKind;space:AgentVaultSpace;project:string|null;date:string|null;tags:string[];status:string|null;
 /** Edges of this node in the returned graph. */
 degree:number;
 /** `<project or space>:<kind>`: nodes of one cluster are drawn near each other even without an edge. */
 cluster:string;
 /** Explicit links and corrections pointing at this entry anywhere in the vault (backlinks). */
 incoming?:number;
}
export interface AgentVaultGraphEdge {source:string;target:string;type:AgentVaultEdgeType;weight:number;label:string|null}
/** One area of the project map: a vault project, or `@global` (shared knowledge, global memories) and `@user` (the owner's notes). */
export interface AgentVaultGraphArea {
 id:string;label:string;space:AgentVaultSpace;project:string|null;
 counts:{knowledge:number;note:number;journal:number};total:number;
 /** The newest date of an entry in it, or null. */
 lastDate:string|null;
 /** Its most used topic tags and its most linked entries. */
 tags:string[];hubs:{ref:string;title:string}[];
}
/** Links between two areas: explicit (links, corrections) and derived (tag, similar) edges between their entries. */
export interface AgentVaultGraphAreaLink {source:string;target:string;explicit:number;derived:number;weight:number}
export interface AgentVaultGraphOverview {areas:AgentVaultGraphArea[];links:AgentVaultGraphAreaLink[]}
export interface AgentVaultGraph {
 nodes:AgentVaultGraphNode[];edges:AgentVaultGraphEdge[];
 /** Sizes of the whole vault graph before filters, and how many nodes matched the filters before the node limit. */
 totals:{nodes:number;edges:number;matched:number};
 truncated:boolean;warnings:string[];builtAt:string;projects:string[];focus:string|null;maxNodes:number;
 /** With `view=projects`: the project map (then `nodes` and `edges` are empty). */
 overview?:AgentVaultGraphOverview;
}
export const AgentVaultHubQuery=z.object({project:z.union([AgentVaultProject,z.literal('@global'),z.literal('')]).optional(),refresh:z.enum(['0','1']).optional()}).strict();
/** An entry as the hub lists it. */
export interface AgentVaultHubItem {ref:string;title:string;kind:AgentVaultKind;date:string|null;project:string|null;space:AgentVaultSpace;links:number;excerpt:string;replacedBy:string|null}
/**
 * The summary of one project (or the whole vault): sizes, most linked entries, recent memories, decisions, lessons and corrections,
 * from the cached graph. Also readable by agents as `vault_read hub:<project>`.
 */
export interface AgentVaultHub {
 project:string|null;label:string;builtAt:string;
 counts:{knowledge:number;note:number;journal:number};lastDate:string|null;
 tags:{tag:string;count:number}[];
 hubs:AgentVaultHubItem[];recent:AgentVaultHubItem[];decisions:AgentVaultHubItem[];lessons:AgentVaultHubItem[];corrections:AgentVaultHubItem[];
 related:{project:string;links:number}[];
}

/*
 * Import of an external Agent Vault (or a plain folder of Markdown notes) uploaded from the owner's browser: a staged session the
 * files are uploaded into in chunks, a dry-run plan, and an apply that writes through the skill's own tools after a backup.
 */
/**
 * Upload limits. A batch (POST …/batch) carries many small files and/or chunks of big files in one request: at most `batchItems`
 * items and `batchBytes` file bytes (before base64), in a JSON body of at most `batchBodyBytes`. Each item follows the chunk rules.
 */
export const agentVaultUploadLimits={fileBytes:5*1024*1024,databaseBytes:64*1024*1024,totalBytes:200*1024*1024,files:20_000,chunkBytes:512*1024,
 // Every request body stays under 1 MB so the bundled Caddy front (request_body max_size 1MB) passes it too.
 batchItems:500,batchBytes:640*1024,batchBodyBytes:960*1024} as const;
/** The durable store of an Agent Vault (SQLite): the only hidden files an upload may carry. */
export const agentVaultDatabaseFiles=['.agent-vault/memory.db'] as const;
/** SQLite side files of a live database: never uploaded (they change while the skill runs and are useless without their database). */
export const agentVaultSqliteSideFile=/-(?:wal|shm|journal)$/i;
/** The reason shown when a file that was picked could not be read later (changed after the selection, or gone). */
export const agentVaultUnreadableReason='선택한 뒤 바뀌었거나 읽을 수 없음';
/** A path inside the uploaded folder: relative, `/`-separated, no `.`/`..` segments, NUL, backslash or drive letter. */
export const AgentVaultUploadPath=z.string().min(1).max(1024).refine(value=>!value.includes('\0')&&!value.includes('\\')&&!value.startsWith('/')&&!/^[A-Za-z]:/.test(value)
 &&value.split('/').length<=32&&value.split('/').every(part=>part!==''&&part!=='.'&&part!=='..'&&part.length<=255),'폴더 안의 상대 경로여야 합니다 (.., 절대 경로, NUL, 역슬래시는 안 됩니다).');
const textExtensions=/\.(?:md|markdown|json)$/i;
/**
 * Why a file of an uploaded folder is left out, or null when it is uploaded. The browser shows these in the preview and Control
 * refuses the same files: hidden files and folders (.git, .obsidian, .trash …) except the vault database, node_modules, binary or
 * unknown file types, files over the size limit, and paths that are not plain relative paths.
 */
export function agentVaultUploadSkip(path:string,bytes:number):string|null{
 if(!AgentVaultUploadPath.safeParse(path).success)return '경로가 올바르지 않습니다';
 const database=(agentVaultDatabaseFiles as readonly string[]).includes(path);
 const parts=path.split('/');
 if(agentVaultSqliteSideFile.test(parts[parts.length-1]!))return 'SQLite 보조 파일(-wal·-shm·-journal)';
 if(!database&&parts.some(part=>part.startsWith('.')))return '숨김 파일·폴더';
 if(parts.includes('node_modules'))return 'node_modules';
 if(!database&&!textExtensions.test(path))return 'Markdown·JSON이 아닌 파일';
 if(bytes>(database?agentVaultUploadLimits.databaseBytes:agentVaultUploadLimits.fileBytes))return database?'64MB를 넘는 데이터베이스':'5MB를 넘는 파일';
 return null;
}
/** What an uploaded folder looks like: an Agent Vault (its top-level areas or its database) or a plain folder of Markdown notes. */
export function agentVaultUploadLayout(paths:readonly string[]){
 const projects=new Set<string>();let shared=0,user=0,meta=0,notes=0,json=0,legacy=0,database=false;
 for(const path of paths){
  const parts=path.split('/');
  if((agentVaultDatabaseFiles as readonly string[]).includes(path)){database=true;continue;}
  if(/\.(?:md|markdown)$/i.test(path))notes++;
  if(/\.json$/i.test(path))json++;
  if(parts[0]==='projects'&&parts.length>2){projects.add(parts[1]!);if(['long-term','logs','worktrees'].includes(parts[2]!)||parts[2]==='agents'&&parts[3]==='handoffs')legacy++;}
  else if(parts[0]==='shared'&&parts.length>1)shared++;
  else if(parts[0]==='user'&&parts.length>1)user++;
  else if(parts[0]==='_meta'&&parts.length>1)meta++;
 }
 const layout:'agent-vault'|'markdown'=database||projects.size>0||meta>0||paths.some(path=>path.startsWith('shared/knowledge/'))?'agent-vault':'markdown';
 return {layout,projects:[...projects].sort(),shared,user,meta,notes,json,legacy,database};
}
export const AgentVaultUploadStart=z.object({
 name:z.string().trim().max(200).optional(),files:z.number().int().min(1).max(agentVaultUploadLimits.files),bytes:z.number().int().min(0).max(agentVaultUploadLimits.totalBytes),
}).strict();
export const AgentVaultUploadChunk=z.object({
 path:AgentVaultUploadPath,offset:z.number().int().min(0),total:z.number().int().min(0).max(agentVaultUploadLimits.databaseBytes),
 /** Base64 bytes of this chunk (at most chunkBytes before encoding). */
 data:z.string().max(Math.ceil(agentVaultUploadLimits.chunkBytes/3)*4+8),
 /** The file's modification time in the owner's browser (ms since epoch): used by the prefer-newer policy when a note has no `updated:`. */
 lastModified:z.number().int().min(0).optional(),
}).strict();
/**
 * Many chunks in one request, applied in order with exactly the rules of AgentVaultUploadChunk (a small file is one chunk at offset 0;
 * consecutive chunks of one big file may follow each other). At most batchItems items and batchBytes file bytes.
 */
export const AgentVaultUploadBatch=z.object({
 items:z.array(AgentVaultUploadChunk).min(1).max(agentVaultUploadLimits.batchItems)
  .refine(items=>items.reduce((sum,item)=>sum+item.data.length,0)<=Math.ceil(agentVaultUploadLimits.batchBytes/3)*4+items.length*4,'한 번에 보내는 파일 바이트가 너무 많습니다 (최대 640KB).'),
}).strict();
/** What the owner chose for one conflict (a note at the same path with other content): overwrite it, keep both, or skip. */
export const AgentVaultConflictChoice=z.enum(['replace','keep-both','skip']);
export type AgentVaultConflictChoice=z.infer<typeof AgentVaultConflictChoice>;
export const AgentVaultUploadOptions=z.object({
 /** keep: each note stays in its project; single: everything (projects, shared knowledge, global memories) goes into `project`. */
 projectMode:z.enum(['keep','single']).default('keep'),project:AgentVaultProject.optional(),
 /**
  * What happens when a note exists with other content, for every conflict: skip it, keep both (the import gets a new name), overwrite
  * it (the old note is backed up first), or take the newer one. The plan id never depends on it: the owner picks after the preview.
  */
 conflict:z.enum(['skip','keep-both','prefer-newer','replace']).default('skip'),
 /** Per-conflict choices that differ from `conflict` (by the path in the upload). */
 resolutions:z.array(z.object({path:AgentVaultUploadPath,choice:AgentVaultConflictChoice}).strict()).max(agentVaultUploadLimits.files).optional(),
}).strict();
/** Files the browser could not read after all (changed after the selection …): they no longer count towards the expected files. */
export const AgentVaultUploadSkipped=z.object({files:z.array(z.object({path:AgentVaultUploadPath,reason:z.string().max(200)}).strict()).min(1).max(100)}).strict();
/** Import from a folder on the AgentOS computer: an absolute path (the server reads it itself). */
export const AgentVaultUploadFromPath=z.object({path:z.string().trim().min(1).max(1024).refine(value=>value.startsWith('/')&&!value.includes('\0'),'AgentOS가 있는 컴퓨터의 절대 경로(/로 시작)여야 합니다.')}).strict();
export const AgentVaultUploadApply=AgentVaultUploadOptions.extend({planId:z.string().regex(/^[a-f0-9]{16}$/)}).strict();
/*
 * Archive upload: the browser packs the chosen folder into one tar.gz (or the owner picks a .zip/.tar.gz/.tgz/.tar file), sends it in
 * pieces of at most `pieceBytes` (base64 in JSON, each request body under the 1 MB proxy limit) and Control unpacks it into the staging
 * folder itself, with the same per-file rules as a folder upload. Unpacking refuses absolute paths, `..`, NUL in names, more than
 * `entries` entries, more than `expandedBytes` unpacked, and archives that unpack to more than `ratio` times their size (past
 * `ratioFloorBytes`); links and devices are never created. ZIP: stored and deflate only.
 */
export const agentVaultArchiveLimits={archiveBytes:200*1024*1024,pieceBytes:640*1024,entries:60_000,expandedBytes:1024*1024*1024,ratio:200,ratioFloorBytes:32*1024*1024} as const;
export const AgentVaultArchiveFormat=z.enum(['tar.gz','tar','zip']);
export type AgentVaultArchiveFormat=z.infer<typeof AgentVaultArchiveFormat>;
/** The archive format for a file name, or null. */
export function agentVaultArchiveFormat(name:string):AgentVaultArchiveFormat|null{
 return /\.(?:tar\.gz|tgz)$/i.test(name)?'tar.gz':/\.tar$/i.test(name)?'tar':/\.zip$/i.test(name)?'zip':null;
}
export const AgentVaultArchiveStart=z.object({
 name:z.string().trim().max(200).optional(),format:AgentVaultArchiveFormat,
 /** The archive's size when known (a picked file); a folder packed while it uploads leaves it out. */
 bytes:z.number().int().min(1).max(agentVaultArchiveLimits.archiveBytes).optional(),
 /** How many files the browser packed (shown only). */
 files:z.number().int().min(0).max(agentVaultArchiveLimits.entries).optional(),
}).strict();
export const AgentVaultArchivePiece=z.object({offset:z.number().int().min(0),data:z.string().min(1).max(Math.ceil(agentVaultArchiveLimits.pieceBytes/3)*4+8)}).strict();
/** The archive is complete at `bytes`: Control unpacks it. */
export const AgentVaultArchiveFinish=z.object({bytes:z.number().int().min(1).max(agentVaultArchiveLimits.archiveBytes)}).strict();
export interface AgentVaultUploadSession {
 id:string;name:string|null;createdAt:string;expiresAt:string;state:'uploading'|'ready'|'applying'|'applied';
 expected:{files:number;bytes:number};received:{files:number;bytes:number;complete:number};
 limits:typeof agentVaultUploadLimits;
 /** An archive upload: its format, the bytes received so far and whether Control unpacked it. */
 archive?:{format:AgentVaultArchiveFormat;bytes:number;extracted:boolean}|null;
}
/** What reading a folder on the AgentOS computer found: how much is imported, what is left out and why, and what happened to the database. */
export interface AgentVaultFolderScan {
 session:AgentVaultUploadSession;root:string;scanned:number;uploaded:number;bytes:number;
 skipped:{reason:string;count:number;examples:string[]}[];
 database:'copied'|'missing'|'failed'|'skipped';databaseNote:string|null;
}
export type AgentVaultUploadAction='create'|'duplicate'|'conflict'|'replace'|'keep-both'|'append'|'credential'|'invalid'|'skipped';
export interface AgentVaultUploadItem {
 /** The file in the upload, or `.agent-vault/memory.db#<id>` for an entry of the uploaded database. */
 path:string;
 /** What it holds: a Markdown note, a durable memory or journal entry (from the database or a legacy journal note), or a layout file. */
 kind:'note'|'knowledge'|'log'|'meta';
 title:string|null;target:string|null;action:AgentVaultUploadAction;reason:string|null;bytes:number;
}
/** A note of the upload whose vault path holds a different note: the owner decides (all at once or one by one). */
export interface AgentVaultUploadConflict {
 path:string;title:string|null;target:string;reason:string;
 /** `updated:` of the note in the vault and of the uploaded one (or its file date). */
 existingUpdated:string|null;uploadedUpdated:string|null;
 /** What is possible for this note (skip always is). */
 choices:AgentVaultConflictChoice[];
 /** The new name keep-both would write to. */
 alternative:string|null;
 /** user/ notes are append-only: overwrite appends the uploaded text. */
 append:boolean;
}
/** Everything that is not written, by reason, so nothing looks lost. */
export interface AgentVaultUploadGroup {action:AgentVaultUploadAction;reason:string;count:number;examples:string[]}
export interface AgentVaultUploadPlan {
 planId:string;sessionId:string;generatedAt:string;layout:'agent-vault'|'markdown';
 detected:{projects:string[];shared:number;user:number;meta:number;notes:number;memories:number;journal:number;legacy:number;json:number;database:boolean};
 options:z.infer<typeof AgentVaultUploadOptions>;targetProjects:string[];newProjects:string[];
 counts:Record<AgentVaultUploadAction,number>;items:AgentVaultUploadItem[];itemsTotal:number;warnings:string[];
 /** Every conflict the owner can decide (at most 5,000 listed). */
 conflicts:AgentVaultUploadConflict[];conflictsTotal:number;
 groups:AgentVaultUploadGroup[];
}
/** Applying runs in the background: 확인 (the plan again), 백업, 쓰기, 색인 (link check), 완료. */
export type AgentVaultUploadJobPhase='plan'|'backup'|'write'|'index'|'done';
export interface AgentVaultUploadJob {
 id:string;name:string|null;planId:string;state:'running'|'done'|'failed';phase:AgentVaultUploadJobPhase;
 /** Items of the current phase: done of total; bytes only while backing up. */
 done:number;total:number;bytes:{done:number;total:number};
 counts:{written:number;keptBoth:number;skipped:number;failed:number};
 startedAt:string;updatedAt:string;finishedAt:string|null;backup:string|null;
 result:AgentVaultUploadResult|null;error:{code:string;message:string}|null;
}
export type AgentVaultUploadOutcome='created'|'duplicate'|'replaced'|'kept-both'|'appended'|'conflict'|'credential'|'invalid'|'skipped'|'failed';
export interface AgentVaultUploadResult {
 planId:string;backup:string|null;counts:Record<AgentVaultUploadOutcome,number>;
 items:(AgentVaultUploadItem&{outcome:AgentVaultUploadOutcome;ref:string|null;error:string|null})[];itemsTotal:number;
 /** The skill's own link audit (tidy, read-only) after the import: link totals, broken links and orphan notes. */
 linkCheck:{total:number;broken:number;orphans:number}|null;
 createdProjects:string[];warnings:string[];
}
/** What creating an entry returns: its ref, and the related entries linked from its `관련:` line (when auto-linking was on). */
export interface AgentVaultCreated {ref:string;created:boolean;links:{ref:string;title:string;score:number}[]}
