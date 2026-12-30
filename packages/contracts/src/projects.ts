import {ChildEngine} from './cli-agents.ts';
import {z} from 'zod';
import {NativeEffortSetting,NativeRequester} from './native-agent.ts';
import {ReportRoute} from './report-route.ts';

/**
 * A project's tiers (workers, orchestrator): the three tiers before `frontier` (2026-12-19). Project rows and settings are read by
 * older generations and web bundles with strict schemas, so `frontier` stays out of them.
 */
export const ProjectTier=z.enum(['light','standard','heavy']);
export type ProjectTier=z.infer<typeof ProjectTier>;

/*
 * Projects (docs/orchestrators.md §3): a long-lived unit of work led by its task orchestrator, a resident conversation (a main native
 * session tied to the project, `native_sessions.project_id`). Step O1: the entity, the orchestrator conversation, the main agent's
 * `project` tool (list/status/create/assign/pause/resume), `project_report` back to the main conversation and the web list.
 * Budgets are shown only (owner decision D5): no caps.
 */

export const projectLimits={nameMax:80,charterMax:8192,statusMax:4096,messageMax:12000,reportMax:6000,maxWorkers:8,listMax:200,promptProjects:10,
 /** Step O4 (§4.2, §5.3): a project's queue (its conversation's queued runs, more than a conversation's 5: hand-overs and events gather) and its runs started per hour. */
 queueMax:10,runsPerHour:12,
 /** Periodic check interval in minutes (0: off); the default is conservative (heavy model runs). */
 checkMinMinutes:30,checkMaxMinutes:10080,checkDefaultMinutes:360} as const;
export const ProjectSlug=z.string().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/,'slug는 소문자·숫자·하이픈 3~40자이며 하이픈으로 시작하거나 끝나지 않습니다.');
export const ProjectState=z.enum(['active','paused','archived']);
export type ProjectState=z.infer<typeof ProjectState>;
/** Why a project is paused: the owner (or a manager, or the main agent) paused it, or an error did. `budget` is reserved for O3. */
export const ProjectPauseReason=z.enum(['owner','error','budget']);
/** Who may talk to the project directly or hand it work (§5.5): owner only, managers (default; automations count), or members too. Guests never. */
export const ProjectAccess=z.enum(['owner','managers','members']);
export type ProjectAccess=z.infer<typeof ProjectAccess>;
export const ProjectAssignmentState=z.enum(['queued','working','done','failed','cancelled']);
/** An absolute working directory (POSIX or Windows), without control characters. */
export const ProjectWorkDir=z.string().trim().min(1).max(4096).refine(value=>/^(?:\/|[A-Za-z]:[\\/])/.test(value)&&!/[\0-\x1f]/.test(value),'작업 폴더는 절대 경로여야 합니다.');

/**
 * The project's Discord place (step O5, owner decision D4): the text channel its conversation talks in, and the forum
 * "<channel>-task" where its workers and hand-overs get posts. `forumProblem`: why there is no forum (the bot may not create
 * channels, the server cannot have forums, the forum was deleted); the project then works in its channel alone.
 */
export const DiscordSnowflake=z.string().regex(/^\d{5,25}$/,'Discord ID는 5~25자리 숫자입니다.');
export const ProjectDiscordForumProblem=z.enum(['denied','unsupported','deleted']);
export type ProjectDiscordForumProblem=z.infer<typeof ProjectDiscordForumProblem>;
export const ProjectDiscord=z.object({guildId:DiscordSnowflake,categoryId:DiscordSnowflake.nullable(),legacyChannelId:DiscordSnowflake.nullable(),forumId:DiscordSnowflake.nullable(),forumProblem:ProjectDiscordForumProblem.nullable(),
 /** The channel the owner chose as the project's main conversation (both directions); null with an older link or a category link. */
 mainChannel:z.object({id:DiscordSnowflake,name:z.string().max(200).nullable()}).nullable().default(null)});
export type ProjectDiscord=z.infer<typeof ProjectDiscord>;
/** The Discord channel that becomes the project's main conversation, or `none` to unlink. */
export const ProjectDiscordChannelInput=z.union([DiscordSnowflake,z.literal('none')]);
/** A channel the owner can choose. `usable`: the Discord settings let the bot answer there; `projectName`: another project has it. */
export const ProjectDiscordChoice=z.object({guildId:DiscordSnowflake,guildName:z.string().nullable(),id:DiscordSnowflake,name:z.string(),category:z.string().nullable(),
 usable:z.boolean(),requireMention:z.boolean(),projectName:z.string().nullable()});
export type ProjectDiscordChoice=z.infer<typeof ProjectDiscordChoice>;
/** What the web and the CLI show and choose from (GET /api/projects/:id/discord). `problem`: why the channels cannot be listed now. */
export const ProjectDiscordView=z.object({discord:ProjectDiscord.nullable(),connected:z.boolean(),state:z.string(),problem:z.string().nullable(),channels:z.array(ProjectDiscordChoice),
 /** Task conversations of the web; with a main channel the owner may open one as a thread of it. */
 conversations:z.array(z.object({id:z.uuid(),title:z.string(),threadId:DiscordSnowflake.nullable()}))});
export type ProjectDiscordView=z.infer<typeof ProjectDiscordView>;
/** The project's Discord connection in words, the same on the web and the CLI. */
export function projectDiscordState(link:ProjectDiscord|null):{connected:boolean;state:string}{
 if(!link)return {connected:false,state:'연결 안 됨 · 본 대화를 메신저에서 볼 수 없습니다'};
 if(link.mainChannel)return {connected:true,state:'본 대화 채널 #'+(link.mainChannel.name??link.mainChannel.id)};
 if(link.categoryId)return {connected:false,state:'본 대화 채널 없음 · 이전 카테고리 연결 '+link.categoryId+'(메시지만 받음)'};
 return {connected:true,state:'이전 방식의 채널 연결 '+link.legacyChannelId};
}

/**
 * Cost of the project conversation and its sub-agents (model.usage records), in USD; shown only, never capped (D5). The totals are
 * every request at its API price (a subscription's use as API-equivalent, an API key's as billed); `apiKey` is the part that went
 * through API-key connections (real billing). Today and this month by the server's local calendar; the total includes what outlived
 * the 30-day run journal (project_usage_archive) and starts at `since`.
 */
const usdAmount=z.number().nonnegative();
export const ProjectCost=z.object({todayUsd:usdAmount,monthUsd:usdAmount,totalUsd:usdAmount,tokens:z.number().int().nonnegative(),
 apiKey:z.object({todayUsd:usdAmount,monthUsd:usdAmount,totalUsd:usdAmount}).default({todayUsd:0,monthUsd:0,totalUsd:0}),
 todayTokens:z.number().int().nonnegative().default(0),monthTokens:z.number().int().nonnegative().default(0),
 requests:z.number().int().nonnegative().default(0),since:z.string().nullable().default(null)});
export type ProjectCost=z.infer<typeof ProjectCost>;
/** One line of a project's cost breakdown: a model, or a conversation (the orchestrator or one worker). */
export const ProjectUsageLine=z.object({key:z.string(),label:z.string(),detail:z.string().nullable(),
 todayUsd:usdAmount,monthUsd:usdAmount,totalUsd:usdAmount,apiKeyUsd:usdAmount,tokens:z.number().int().nonnegative(),requests:z.number().int().nonnegative()});
export type ProjectUsageLine=z.infer<typeof ProjectUsageLine>;
/** A project's cost by model and by conversation (orchestrator first, then workers by cost; at most 50 each, the rest summed as "그 외"). */
export const ProjectUsage=z.object({cost:ProjectCost,models:z.array(ProjectUsageLine),workers:z.array(ProjectUsageLine)});
export type ProjectUsage=z.infer<typeof ProjectUsage>;
/** What a periodic check did last: started a run, or why it was skipped. */
export const ProjectCheckOutcome=z.enum(['started','skipped-idle','skipped-busy','skipped-hourly','failed']);
export type ProjectCheckOutcome=z.infer<typeof ProjectCheckOutcome>;
/**
 * The project's periodic check (step O4): its own interval (null: projects.checkMinutes), the interval in force (0: off — also while
 * paused or archived), when the last one was due and taken, what it did and when the next is due (null: none).
 */
export const ProjectCheck=z.object({minutes:z.number().int().nullable(),effectiveMinutes:z.number().int().nonnegative(),lastAt:z.string().nullable(),
 lastOutcome:z.string().nullable(),nextAt:z.string().nullable()});
export type ProjectCheck=z.infer<typeof ProjectCheck>;
/** Changing a project's check interval: minutes (0: off, 30–10080) or null (follow projects.checkMinutes). */
export const ProjectCheckMinutes=z.number().int().refine(value=>value===0||value>=projectLimits.checkMinMinutes&&value<=projectLimits.checkMaxMinutes,'점검 주기는 0(끄기) 또는 '+projectLimits.checkMinMinutes+'~'+projectLimits.checkMaxMinutes+'분입니다.');
export const ProjectCheckChange=z.object({minutes:ProjectCheckMinutes.nullable()}).strict();
/** Setting a project's default report route (POST /api/projects/:id/report-route): a route, or null (the managers' DM). */
export const ProjectReportRouteChange=z.object({route:ReportRoute.nullable()}).strict();

export const Project=z.object({
 id:z.uuid(),slug:ProjectSlug,name:z.string().min(1).max(projectLimits.nameMax),charter:z.string().max(projectLimits.charterMax),
 workDir:z.string(),repo:z.string().nullable(),vaultProject:z.string(),
 /** The task orchestrator's conversation (a main native session). */
 sessionId:z.uuid(),
 /** The model its conversation chose (null: `orchestrator.tier`, heavy by default, from the default model's provider). */
 connectionId:z.uuid().nullable(),model:z.string().nullable(),
 workerTier:ProjectTier,maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers),access:ProjectAccess,
 state:ProjectState,pausedReason:ProjectPauseReason.nullable(),
 /** The orchestrator's latest status summary (project_report). */
 statusMd:z.string(),
 createdBy:NativeRequester.nullable(),createdAt:z.string(),updatedAt:z.string(),
 /** Its Discord text channel and task forum (step O5); null: not linked. */
 discord:ProjectDiscord.nullable().default(null),
 /** Where its automations and notices report by default (report-route.ts) and the name it was checked under; null: the managers' DM. */
 reportRoute:z.object({route:ReportRoute,label:z.string().max(200)}).nullable().default(null),
});
export type Project=z.infer<typeof Project>;
/** A project as the list shows it: with its latest activity, what its conversation does now, open hand-overs and cost. */
export const ProjectSummary=Project.extend({
 category:z.string().optional(),categoryKey:z.string().optional(),
 lastActivityAt:z.string().nullable(),
 /** State of the newest run of its conversation (null: never ran). */
 runState:z.string().nullable(),
 openAssignments:z.number().int().nonnegative(),
 /** Project TODO items not done or cancelled (project-todos.ts); 0 from an older Control. */
 openTodos:z.number().int().nonnegative().default(0),
 activeWorkers:z.number().int().nonnegative(),
 cost:ProjectCost,
 /** Its periodic check (step O4); null from an older Control. */
 check:ProjectCheck.nullable().default(null),
});
export type ProjectSummary=z.infer<typeof ProjectSummary>;
export const ProjectList=z.object({items:z.array(ProjectSummary),settings:z.object({enabled:z.boolean(),maxWorkers:z.number().int(),tier:ProjectTier,mainTier:z.enum(['default','heavy']),
 /** Step O4/O3: the global check interval (0: off) and the daily cost the owner is told about (0: never). */
 checkMinutes:z.number().int().nonnegative().default(projectLimits.checkDefaultMinutes),costAlertUsd:z.number().nonnegative().default(0),
 /** projects.todoWake: when a project TODO change wakes a resting orchestrator. */
 todoWake:z.enum(['off','blocked','all']).default('blocked')})});
export type ProjectList=z.infer<typeof ProjectList>;

export const ProjectAssignment=z.object({
 id:z.uuid(),projectId:z.uuid(),fromSessionId:z.uuid().nullable(),fromRunId:z.uuid().nullable(),runId:z.uuid().nullable(),
 requester:NativeRequester.nullable(),message:z.string(),priority:z.enum(['normal','high']),state:ProjectAssignmentState,
 resultSummary:z.string().nullable(),createdAt:z.string(),finishedAt:z.string().nullable(),
});
export type ProjectAssignment=z.infer<typeof ProjectAssignment>;
export const ProjectDetail=z.object({project:ProjectSummary,assignments:z.array(ProjectAssignment),
 /** Cost by model and conversation (step O3); null from an older Control. */
 usage:ProjectUsage.nullable().default(null)});
export type ProjectDetail=z.infer<typeof ProjectDetail>;

/** Creating a project: from the web (owner) or the main agent's `project create` (an owner's or manager's run, D1: no approval card). */
export const ProjectCreate=z.object({
 name:z.string().trim().min(1).max(projectLimits.nameMax),
 slug:ProjectSlug.optional(),
 charter:z.string().max(projectLimits.charterMax).optional(),
 workDir:ProjectWorkDir,
 repo:z.string().trim().min(1).max(500).optional(),
 access:ProjectAccess.optional(),
 workerTier:ProjectTier.optional(),
 maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers).optional(),
}).strict();
export type ProjectCreate=z.infer<typeof ProjectCreate>;
/** The web console can let AgentOS allocate a working directory. The explicit-path contract remains for existing integrations. */
export const ManagedProjectCreate=ProjectCreate.omit({workDir:true});
export const WebProjectCreate=ManagedProjectCreate.extend({workDir:ProjectWorkDir.optional()});
export const ProjectStateChange=z.object({state:ProjectState,reason:z.string().trim().max(500).optional()}).strict();
/** The owner chooses or unlinks a project's main Discord channel (POST /api/projects/:id/discord, /api/cli/projects/:id/discord). */
export const ProjectDiscordLink=z.object({channel:ProjectDiscordChannelInput}).strict();
/** The owner opens a task conversation of the web as a thread of the main channel. */
export const ProjectDiscordThread=z.object({sessionId:z.uuid()}).strict();

/** A slug from a name: ASCII letters and digits kept, the rest a hyphen; `project` when nothing is left. */
export function slugFrom(name:string):string{
 const base=name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,40).replace(/-+$/,'');
 return base.length>=3?base:('project-'+base).replace(/-+$/,'').slice(0,40)||'project';
}

/** The main agent's `project` tool (flat top-level fields, like agentos_settings). */
export const ProjectToolInput=z.object({
 action:z.enum(['list','status','create','update','assign','pause','resume']),
 project:z.string().trim().min(1).max(80).optional().describe('slug or id'),
 message:z.string().trim().min(1).max(projectLimits.messageMax).optional().describe('assign: the work, self-contained'),
 priority:z.enum(['normal','high']).optional(),
 name:z.string().trim().min(1).max(projectLimits.nameMax).optional(),
 slug:ProjectSlug.optional(),
 charter:z.string().max(projectLimits.charterMax).optional().describe('create: goal, scope, definition of done, what not to do'),
 workDir:ProjectWorkDir.optional(),
 reason:z.string().trim().min(1).max(500).optional(),
 discordChannel:z.literal('none').optional().describe('update: none unlinks its Discord channel (only the owner chooses one, in the web or CLI)'),
 checkMinutes:ProjectCheckMinutes.nullable().optional().describe('update: periodic check interval in minutes (0 off, null default)'),
 reportRoute:ReportRoute.nullable().optional().describe('update: default report route of its automations and notices: discord:<guildId>/<channelId>[/<threadId>], telegram:<chatId>, slack:<channelId>, or null (managers\' DM)'),
}).strict();
export type ProjectToolInput=z.infer<typeof ProjectToolInput>;
/** The task orchestrator's `project_report`: progress, done, a question or an escalation, to the main conversation that handed the work. */
export const ProjectReportInput=z.object({
 kind:z.enum(['progress','done','question','escalation']),
 text:z.string().trim().min(1).max(projectLimits.reportMax),
 assignmentId:z.uuid().optional(),
 status:z.string().max(projectLimits.statusMax).optional().describe('the project status summary to keep (replaces the previous one)'),
}).strict();
export type ProjectReportInput=z.infer<typeof ProjectReportInput>;


export const ProjectHarness=ChildEngine;
const hostAlias=z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
export const ProjectRunDefaults=z.object({
 environment:z.discriminatedUnion('kind',[z.object({kind:z.literal('local')}).strict(),z.object({kind:z.enum(['dev-host','sandbox']),host:hostAlias}).strict()]).optional(),
 workDir:ProjectWorkDir.optional(),
 repository:z.string().trim().min(1).max(500).refine(value=>!/[:][/]{2}[^/]*@|[\r\n?#]/.test(value),'인증 정보나 쿼리가 없는 저장소 주소를 입력하세요.').optional(),
 branch:z.string().trim().min(1).max(200).regex(/^[^\s\u0000-\u001f~^:?*\[\\]+$/u).optional(),
 allowedHarnesses:z.array(ProjectHarness).min(1).max(ProjectHarness.options.length).optional(),preferredHarness:ProjectHarness.optional(),
 model:z.object({connectionId:z.uuid(),model:z.string().trim().min(1).max(200)}).strict().optional(),
 effort:NativeEffortSetting.optional(),instructions:z.string().trim().min(1).max(8192).optional(),shareInstructions:z.boolean().optional(),
}).strict().refine(value=>!value.allowedHarnesses||!value.preferredHarness||value.allowedHarnesses.includes(value.preferredHarness),'선호 하니스는 허용한 하니스 중에서 고르세요.')
 .refine(value=>!value.environment||value.environment.kind==='local'||((!value.preferredHarness||value.preferredHarness==='native')&&(!value.allowedHarnesses||value.allowedHarnesses.every(h=>h==='native'))),'원격 실행에는 네이티브 하니스만 쓸 수 있습니다.');
export type ProjectRunDefaults=z.infer<typeof ProjectRunDefaults>;
export const ProjectRunSettings=z.object({name:z.string().trim().min(1).max(projectLimits.nameMax),defaults:ProjectRunDefaults}).strict();
export const ProjectRunSettingsView=ProjectRunSettings.extend({suggestions:z.object({workDir:ProjectWorkDir.optional(),repository:z.string().optional()})});
export type ProjectRunSettingsView=z.infer<typeof ProjectRunSettingsView>;
