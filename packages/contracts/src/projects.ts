import {z} from 'zod';
import {NativeRequester,NativeTier} from './native-agent.ts';

/*
 * Projects (docs/orchestrators.md §3): a long-lived unit of work led by its task orchestrator, a resident conversation (a main native
 * session tied to the project, `native_sessions.project_id`). Step O1: the entity, the orchestrator conversation, the main agent's
 * `project` tool (list/status/create/assign/pause/resume), `project_report` back to the main conversation and the web list.
 * Budgets are shown only (owner decision D5): no caps.
 */

export const projectLimits={nameMax:80,charterMax:8192,statusMax:4096,messageMax:12000,reportMax:6000,maxWorkers:8,listMax:200,promptProjects:10} as const;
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
export const ProjectDiscord=z.object({guildId:DiscordSnowflake,channelId:DiscordSnowflake,forumId:DiscordSnowflake.nullable(),forumProblem:ProjectDiscordForumProblem.nullable()});
export type ProjectDiscord=z.infer<typeof ProjectDiscord>;
/**
 * Which Discord channel a project talks in: a text channel id, `new` (the bot creates a private text channel named after the
 * project; `new:<server id>` or `new:<server id>:<category id>` where the bot is in several servers or it belongs in a category),
 * or `none` (unlinked: the conversation goes back to the web only).
 */
export const ProjectDiscordChannelInput=z.string().trim().regex(/^(?:\d{5,25}|new(?::\d{5,25}(?::\d{5,25})?)?|none)$/,'discordChannel은 채널 ID, new(또는 new:<서버 ID>[:<카테고리 ID>]), none 중 하나입니다.');

/** API-equivalent cost of the project conversation and its sub-agents (model.usage records), in USD; shown only (D5). */
export const ProjectCost=z.object({todayUsd:z.number().nonnegative(),monthUsd:z.number().nonnegative(),totalUsd:z.number().nonnegative(),tokens:z.number().int().nonnegative()});
export type ProjectCost=z.infer<typeof ProjectCost>;

export const Project=z.object({
 id:z.uuid(),slug:ProjectSlug,name:z.string().min(1).max(projectLimits.nameMax),charter:z.string().max(projectLimits.charterMax),
 workDir:z.string(),repo:z.string().nullable(),vaultProject:z.string(),
 /** The task orchestrator's conversation (a main native session). */
 sessionId:z.uuid(),
 /** The model its conversation chose (null: `orchestrator.tier`, heavy by default, from the default model's provider). */
 connectionId:z.uuid().nullable(),model:z.string().nullable(),
 workerTier:NativeTier,maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers),access:ProjectAccess,
 state:ProjectState,pausedReason:ProjectPauseReason.nullable(),
 /** The orchestrator's latest status summary (project_report). */
 statusMd:z.string(),
 createdBy:NativeRequester.nullable(),createdAt:z.string(),updatedAt:z.string(),
 /** Its Discord text channel and task forum (step O5); null: not linked. */
 discord:ProjectDiscord.nullable().default(null),
});
export type Project=z.infer<typeof Project>;
/** A project as the list shows it: with its latest activity, what its conversation does now, open hand-overs and cost. */
export const ProjectSummary=Project.extend({
 lastActivityAt:z.string().nullable(),
 /** State of the newest run of its conversation (null: never ran). */
 runState:z.string().nullable(),
 openAssignments:z.number().int().nonnegative(),
 activeWorkers:z.number().int().nonnegative(),
 cost:ProjectCost,
});
export type ProjectSummary=z.infer<typeof ProjectSummary>;
export const ProjectList=z.object({items:z.array(ProjectSummary),settings:z.object({enabled:z.boolean(),maxWorkers:z.number().int(),tier:NativeTier,mainTier:z.enum(['default','heavy'])})});
export type ProjectList=z.infer<typeof ProjectList>;

export const ProjectAssignment=z.object({
 id:z.uuid(),projectId:z.uuid(),fromSessionId:z.uuid().nullable(),fromRunId:z.uuid().nullable(),runId:z.uuid().nullable(),
 requester:NativeRequester.nullable(),message:z.string(),priority:z.enum(['normal','high']),state:ProjectAssignmentState,
 resultSummary:z.string().nullable(),createdAt:z.string(),finishedAt:z.string().nullable(),
});
export type ProjectAssignment=z.infer<typeof ProjectAssignment>;
export const ProjectDetail=z.object({project:ProjectSummary,assignments:z.array(ProjectAssignment)});
export type ProjectDetail=z.infer<typeof ProjectDetail>;

/** Creating a project: from the web (owner) or the main agent's `project create` (an owner's or manager's run, D1: no approval card). */
export const ProjectCreate=z.object({
 name:z.string().trim().min(1).max(projectLimits.nameMax),
 slug:ProjectSlug.optional(),
 charter:z.string().max(projectLimits.charterMax).optional(),
 workDir:ProjectWorkDir,
 repo:z.string().trim().min(1).max(500).optional(),
 access:ProjectAccess.optional(),
 workerTier:NativeTier.optional(),
 maxWorkers:z.number().int().min(1).max(projectLimits.maxWorkers).optional(),
 /** Links a Discord text channel right after creation (step O5; see ProjectDiscordChannelInput). */
 discordChannel:ProjectDiscordChannelInput.optional(),
}).strict();
export type ProjectCreate=z.infer<typeof ProjectCreate>;
export const ProjectStateChange=z.object({state:ProjectState,reason:z.string().trim().max(500).optional()}).strict();
/** Linking or unlinking a project's Discord channel (web: POST /api/projects/:id/discord; tool: project update). */
export const ProjectDiscordLink=z.object({channel:ProjectDiscordChannelInput}).strict();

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
 discordChannel:ProjectDiscordChannelInput.optional().describe('create/update: Discord text channel id, new, or none'),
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
