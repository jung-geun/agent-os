import {z} from 'zod';

/** Storage clean-up (docs/storage.md): what AgentOS may remove from its own folders, by how safe the removal is. */
export const storageAreas=['node-modules','build-cache','worktree','tool-output','update-cache','temp','scratch','system-tmp','releases'] as const;
export const StorageArea=z.enum(storageAreas);
export type StorageArea=z.infer<typeof StorageArea>;
export const storageAreaLabels:Record<StorageArea,string>={
 'node-modules':'끝난 워크트리의 node_modules','build-cache':'끝난 워크트리의 빌드 결과(dist 등)','worktree':'끝난 워크트리 폴더(브랜치는 남김)',
 releases:'이전 AgentOS 릴리스',
 'system-tmp':'실행 기록으로 확인된 시스템 임시 폴더',
 scratch:'대화별 임시 폴더',
 'tool-output':'도구 출력 파일','update-cache':'받아 둔 업데이트 파일','temp':'AgentOS 내부 임시 폴더',
};
/** A: can be made again, automatic. B: restorable from the history for 14 days. C: never automatic, listed with the reason. */
export const StorageClass=z.enum(['A','B','C']);
export type StorageClass=z.infer<typeof StorageClass>;

export const StorageSettings=z.object({
 enabled:z.boolean(),
 /** Scheduled run at most this often, and only when nothing runs. */
 intervalHours:z.number().int().min(1).max(24*30),
 /** Class A: node_modules and build output of a finished worktree go this long after it finished. */
 moduleHours:z.number().int().min(1).max(24*365),
 /** Class B: a finished worktree folder goes after this many days. */
 worktreeDays:z.number().int().min(1).max(3650),
 toolOutputDays:z.number().int().min(1).max(3650),
 tempHours:z.number().int().min(1).max(24*365),
 /** Newest update archives that stay. */
 updateKeep:z.number().int().min(1).max(20),
 lowSpacePercent:z.number().min(1).max(90),
 lowSpaceGb:z.number().min(1).max(2000),
 /** Null uses 10% of the volume, capped at 25 GiB. */
 budgetGb:z.number().min(1).max(2000).nullable(),
 /** Areas the automatic run may touch (a hand run can pick any). */
 areas:z.array(StorageArea).max(10),
}).strict();
export type StorageSettings=z.infer<typeof StorageSettings>;
export const storageDefaults:StorageSettings={enabled:true,intervalHours:24,moduleHours:6,worktreeDays:7,toolOutputDays:3,tempHours:24,updateKeep:1,lowSpacePercent:10,lowSpaceGb:15,budgetGb:null,areas:[...storageAreas]};
export const restoreDays=14;

export const StorageCandidate=z.object({
 id:z.string(),area:StorageArea,class:StorageClass,label:z.string(),
 /** Paths that would be removed (a worktree folder, its node_modules directories, files). */
 paths:z.array(z.string()),
 /** Upper-bound estimate of allocated bytes (APFS clones and snapshots can keep blocks) (symlinks and hard-linked files count 0). */
 bytes:z.number(),
 /** Age in whole days of what is removed (since the work finished or the file changed). */
 ageDays:z.number(),
 reason:z.string(),
 /** Set when the entry is only listed: why it is not removed. */
 refused:z.string().optional(),
 /** Commits that are saved under a ref in the main repository before the folder goes. */
 saves:z.boolean().optional(),
}).strict();
export type StorageCandidate=z.infer<typeof StorageCandidate>;

export const StorageSpace=z.object({free:z.number(),total:z.number(),low:z.boolean()}).strict();
export const StoragePreview=z.object({
 id:z.string(),at:z.number(),space:StorageSpace,
 items:z.array(StorageCandidate),
 freeable:z.number(),
 byArea:z.array(z.object({area:StorageArea,count:z.number(),bytes:z.number()}).strict()),
 /** Only listed, never removed by AgentOS. */
 refused:z.array(StorageCandidate),
}).strict();
export type StoragePreview=z.infer<typeof StoragePreview>;

export const StorageHistoryItem=z.object({
 id:z.string(),area:StorageArea,class:StorageClass,label:z.string(),paths:z.array(z.string()),bytes:z.number(),
 status:z.enum(['removed','skipped','failed','restored','pending']),reason:z.string().optional(),
 restore:z.object({repo:z.string(),dir:z.string(),branch:z.string().nullable(),ref:z.string().nullable(),until:z.number()}).strict().optional(),
}).strict();
export type StorageHistoryItem=z.infer<typeof StorageHistoryItem>;
export const StorageHistoryEntry=z.object({
 id:z.string(),at:z.number(),source:z.enum(['owner','cli','chat','scheduled','low-space','finished-child','budget']),
 /** Free bytes measured before and after; `freed` is their difference, `estimated` the preview's sum. */
 freeBefore:z.number(),freeAfter:z.number(),freed:z.number(),estimated:z.number(),cancelled:z.boolean(),
 items:z.array(StorageHistoryItem),
}).strict();
export type StorageHistoryEntry=z.infer<typeof StorageHistoryEntry>;

export const StorageProgress=z.object({
 state:z.enum(['idle','scanning','cleaning','cancelling']),done:z.number(),total:z.number(),bytes:z.number(),current:z.string().nullable(),
}).strict();
export type StorageProgress=z.infer<typeof StorageProgress>;

export const StorageUsage=z.object({at:z.number(),used:z.number(),areas:z.array(z.object({name:z.string(),bytes:z.number(),ageDays:z.number().nullable(),policy:z.string()}).strict())}).strict();
export type StorageUsage=z.infer<typeof StorageUsage>;
export const StorageBudget=StorageUsage.extend({limit:z.number(),exceeded:z.boolean()});
export type StorageBudget=z.infer<typeof StorageBudget>;

export const StorageView=z.object({
 settings:StorageSettings,space:StorageSpace,budget:StorageBudget.nullable().optional(),progress:StorageProgress,history:z.array(StorageHistoryEntry),
 last:z.number().nullable(),next:z.number().nullable(),
}).strict();
export type StorageView=z.infer<typeof StorageView>;
/** The git worktrees of one repository (native-worktree.ts `overview`): folders AgentOS keeps, and those somebody made with git alone. */
export const StorageWorktreeRepo=z.object({
 repo:z.string(),busy:z.number(),free:z.number(),
 /** Folders of ended work that had to stay: why, and the files that would be lost (names only). */
 kept:z.array(z.object({path:z.string(),branch:z.string().nullable(),why:z.string(),files:z.array(z.string())})),
 /** Only listed: AgentOS never deletes these by itself. */
 unmanaged:z.array(z.object({path:z.string(),branch:z.string().nullable()})),
});
export type StorageWorktreeRepo=z.infer<typeof StorageWorktreeRepo>;
export const worktreePool={default:8,max:64} as const;
export const WorktreePoolLimit=z.number().int().min(0).max(worktreePool.max);
export const StorageWorktrees=z.object({limit:WorktreePoolLimit,repos:z.array(StorageWorktreeRepo)});
export type StorageWorktrees=z.infer<typeof StorageWorktrees>;
export const StorageWorktreesRequest=z.object({limit:WorktreePoolLimit}).strict();
export const StorageApply=z.object({previewId:z.string().max(100),ids:z.array(z.string().max(200)).min(1).max(1000)}).strict();
export const StorageRestore=z.object({entry:z.string().max(100),item:z.string().max(200)}).strict();
export const StoragePreviewRequest=z.object({areas:z.array(StorageArea).min(1).max(storageAreas.length).optional()}).strict();
