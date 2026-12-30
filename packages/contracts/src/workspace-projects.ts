import {z} from 'zod';

/*
 * Workspace project spine (docs/workspace-projects.md; migration 0064; apps/control/src/workspace-projects.ts).
 *
 * A project is the existing `projects` row (projects.ts): its id is its identity. A conversation is never the project: a project has
 * its orchestrator conversation (projects.session_id) and any number of others (project_sessions). The spine says
 *   - which folder on which machine is a project (host id + canonical root; never a folder name),
 *   - which chat channels are authorised for it (stable key of ids: platform, connector, team, channel; never a channel name),
 *   - which conversations it has, who may see each (privacy per origin), the harness each used last and its checkout.
 * This file is the contract the picker, upload and git adapters build on; none of those is implemented here.
 */

export const workspaceProjectLimits={rootMax:4096,labelMax:200,sessionListMax:200,candidateMax:20,groupMax:50,originMax:200,
 /** How long a conversation holds its workspace's root after it was last opened or renewed. */
 leaseSeconds:600,leaseMaxSeconds:3600,
 /** A claim on a workspace (a Control creating its project) may be taken over after this. */
 claimStaleSeconds:60} as const;

/** A machine: 'h-' + 32 hex of a digest of its machine id (workspace-host.ts). Never a host name. */
export const WorkspaceHostId=z.string().regex(/^h-[0-9a-f]{32}$/,'호스트 ID 형식이 아닙니다.');
export type WorkspaceHostId=z.infer<typeof WorkspaceHostId>;
/** An absolute path (POSIX or Windows) without control characters, as the machine it is on wrote it. */
export const WorkspacePath=z.string().min(1).max(workspaceProjectLimits.rootMax).refine(value=>/^(?:\/|[A-Za-z]:[\\/])/.test(value)&&!/[\0-\x1f]/.test(value),'절대 경로여야 합니다.');
/** The agent harness a conversation ran under ('native', 'claude-code', 'codex', …): an id, lower case. */
export const HarnessId=z.string().regex(/^[a-z0-9][a-z0-9._-]{0,39}$/,'하니스 ID는 소문자·숫자·._- 1~40자입니다.');
export type HarnessId=z.infer<typeof HarnessId>;

/**
 * Where a terminal is: the client's machine, its working directory and what the client found there. Everything here is the client's
 * claim about ITS machine. Control uses the paths on its own file system only when `hostId` is Control's own host id and the folder
 * exists there; otherwise they are opaque text that identifies a workspace of that other machine and nothing is read or created.
 */
export const WorkspaceLocation=z.object({
 hostId:WorkspaceHostId,hostLabel:z.string().trim().max(workspaceProjectLimits.labelMax).optional(),
 cwd:WorkspacePath,
 /** The client's home directory: a terminal opened there (or at the file system root) belongs to no project. */
 home:WorkspacePath.optional(),
 /** The main repository root the client found for cwd (linked worktrees resolve to their main repository); absent: not a repository. */
 gitRoot:WorkspacePath.optional(),
}).strict();
export type WorkspaceLocation=z.infer<typeof WorkspaceLocation>;

export const WorkspaceResolveRequest=z.object({location:WorkspaceLocation,
 /** false: only look (a picker); true (default): a new folder on the Control machine gets a project. */
 create:z.boolean().default(true)}).strict();
export type WorkspaceResolveRequest=z.input<typeof WorkspaceResolveRequest>;

export const ProjectWorkspace=z.object({id:z.uuid(),projectId:z.uuid(),hostId:WorkspaceHostId,hostLabel:z.string().nullable(),root:z.string(),rootKind:z.enum(['git','dir']),
 /** Whether the root is a folder of the Control machine (checked there). false: a remote client's path; Control has no such folder. */
 onControl:z.boolean(),createdAt:z.string(),lastUsedAt:z.string()});
export type ProjectWorkspace=z.infer<typeof ProjectWorkspace>;

/** What the spine says of a project: enough to show and to name it; the full project is GET /api/cli/projects. */
export const WorkspaceProjectRef=z.object({id:z.uuid(),slug:z.string(),name:z.string(),state:z.enum(['active','paused','archived']),workDir:z.string(),
 /** Its orchestrator conversation (never listed among its sessions here). */
 orchestratorSessionId:z.uuid(),
 /** The harness of the conversation used last (among those the reader may see); null: none recorded. */
 lastHarness:HarnessId.nullable(),lastSessionId:z.uuid().nullable()});
export type WorkspaceProjectRef=z.infer<typeof WorkspaceProjectRef>;

/**
 * Where a conversation works. `root`: the workspace's own folder. `worktree`: a checkout of its own, because another conversation
 * held the root when it started or resumed; `state` planned until a git adapter made it (`ready`) or could not (`failed`).
 * `none`: no folder on the Control machine (a chat conversation, or a remote client's workspace). `shared`: the root is held by
 * another conversation and the workspace is not a git repository, so it cannot be isolated: the caller must warn.
 */
export const SessionCheckout=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('none')}),
 z.object({kind:z.literal('root'),path:z.string(),leaseUntil:z.string().nullable(),shared:z.boolean().default(false),heldBy:z.uuid().nullable().default(null)}),
 z.object({kind:z.literal('worktree'),path:z.string(),branch:z.string(),base:z.string(),state:z.enum(['planned','ready','failed'])}),
]);
export type SessionCheckout=z.infer<typeof SessionCheckout>;

/** Where a conversation of a project came from. */
export const ProjectSessionSource=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('workspace'),workspaceId:z.uuid(),hostId:WorkspaceHostId}),
 z.object({kind:z.literal('origin'),originId:z.uuid(),stableKey:z.string(),threadId:z.string()}),
 z.object({kind:z.literal('project')}),
]);
export const ProjectSession=z.object({sessionId:z.uuid(),projectId:z.uuid(),title:z.string(),source:ProjectSessionSource,
 harness:HarnessId.nullable(),checkout:SessionCheckout,
 /** State of its newest main run (null: never ran) and whether one is queued or running now. */
 lastState:z.string().nullable(),active:z.boolean(),archived:z.boolean(),createdAt:z.string(),lastUsedAt:z.string()});
export type ProjectSession=z.infer<typeof ProjectSession>;
export const ProjectSessionList=z.object({project:WorkspaceProjectRef,items:z.array(ProjectSession)});
export type ProjectSessionList=z.infer<typeof ProjectSessionList>;

/**
 * What a folder is.
 *  - neutral: no project (home, file system root, an AgentOS private folder, or projects are off). Nothing was created.
 *  - bound: the project of this workspace, with the conversations of the project that were started from THIS workspace, newest first.
 *    `created`: the project was made by this call.
 *  - ambiguous: several existing projects have this folder as their working directory; none was chosen. Link one explicitly.
 *  - unbound: nothing is linked and nothing was created (create:false, or the folder is on another machine than Control).
 */
export const WorkspaceResolution=z.discriminatedUnion('state',[
 z.object({state:z.literal('neutral'),reason:z.enum(['home','root','protected','disabled','restricted']),detail:z.string().optional()}),
 z.object({state:z.literal('bound'),created:z.boolean(),project:WorkspaceProjectRef,workspace:ProjectWorkspace,sessions:z.array(ProjectSession)}),
 z.object({state:z.literal('ambiguous'),root:z.string(),candidates:z.array(WorkspaceProjectRef)}),
 z.object({state:z.literal('unbound'),root:z.string(),rootKind:z.enum(['git','dir']),onControl:z.boolean(),reason:z.enum(['remote','lookup'])}),
]);
export type WorkspaceResolution=z.infer<typeof WorkspaceResolution>;

/** Links a workspace to an existing project by the owner's choice (an ambiguous or a remote folder). Idempotent for the same project. */
export const WorkspaceLinkRequest=z.object({location:WorkspaceLocation,project:z.string().trim().min(1).max(80)}).strict();

/** Starts a conversation of a project from a workspace. `key`: the same key returns the same conversation (a retried request). */
export const ProjectSessionCreate=z.object({workspaceId:z.uuid().optional(),title:z.string().trim().min(1).max(200).optional(),harness:HarnessId.optional(),
 key:z.string().trim().min(8).max(80).optional()}).strict();
/** Opens a conversation again: renews its hold of the root (or moves it to a worktree when another holds it) and records the harness. */
export const ProjectSessionResume=z.object({harness:HarnessId.optional(),leaseSeconds:z.number().int().min(0).max(workspaceProjectLimits.leaseMaxSeconds).optional()}).strict();
export const ProjectSessionOpened=z.object({project:WorkspaceProjectRef,session:ProjectSession,created:z.boolean(),
 /** Set when this call moved the conversation from the root to a worktree of its own. */
 moved:z.boolean().default(false)});
export type ProjectSessionOpened=z.infer<typeof ProjectSessionOpened>;

// ---- chat origins ----

export const OriginPlatform=z.enum(['discord','slack']);
export type OriginPlatform=z.infer<typeof OriginPlatform>;
const originPart=z.string().regex(/^[A-Za-z0-9._-]{1,40}$/,'ID는 영숫자·._- 1~40자입니다.');
/**
 * A chat channel by ids alone. `connectorId`: the bot the message came through (Discord application id, Slack app or bot id), so two
 * bots, or one channel id under two connectors, are never one origin. `teamId`: the Discord server or the Slack workspace: Slack
 * channel ids are unique only inside their workspace.
 */
export const OriginAddress=z.object({platform:OriginPlatform,connectorId:originPart,teamId:originPart,channelId:originPart}).strict();
export type OriginAddress=z.infer<typeof OriginAddress>;
/** `<platform>:<connector>:<team>:<channel>`: the identity of an origin. Names and labels are never part of it. */
export function originStableKey(address:OriginAddress):string{
 const value=OriginAddress.parse(address);
 return [value.platform,value.connectorId,value.teamId,value.channelId].join(':');
}
export function parseOriginStableKey(key:string):OriginAddress|null{
 const parts=key.split(':');
 if(parts.length!==4)return null;
 const parsed=OriginAddress.safeParse({platform:parts[0],connectorId:parts[1],teamId:parts[2],channelId:parts[3]});
 return parsed.success?parsed.data:null;
}
/**
 * Who beside the owner may see (list, resume) the conversations started in an origin:
 *  - origin (default): only that channel itself;
 *  - group: every channel of its channel group;
 *  - project: every channel authorised for the project.
 * Conversations started from a workspace (terminal) or the web are the owner's and are never shown to a channel.
 */
export const OriginVisibility=z.enum(['origin','group','project']);
export type OriginVisibility=z.infer<typeof OriginVisibility>;
export const ProjectOrigin=z.object({id:z.uuid(),projectId:z.uuid(),groupId:z.uuid(),address:OriginAddress,stableKey:z.string(),label:z.string().nullable(),
 visibility:OriginVisibility,authorizedAt:z.string(),revokedAt:z.string().nullable(),
 /** Taken over from the project's Discord link of before the spine (projects.discord_channel_id). */
 legacy:z.boolean()});
export type ProjectOrigin=z.infer<typeof ProjectOrigin>;
export const ProjectChannelGroup=z.object({id:z.uuid(),projectId:z.uuid(),name:z.string(),origins:z.array(ProjectOrigin)});
export type ProjectChannelGroup=z.infer<typeof ProjectChannelGroup>;
export const ProjectChannelGroupList=z.object({project:WorkspaceProjectRef,groups:z.array(ProjectChannelGroup)});
/** Authorises a channel for a project (owner). `group`: the group's name (created when new; default 'default'). */
export const OriginAuthorize=z.object({address:OriginAddress,group:z.string().trim().min(1).max(80).default('default'),label:z.string().trim().max(workspaceProjectLimits.labelMax).optional(),
 visibility:OriginVisibility.default('origin')}).strict();

/** Who reads: the owner (terminal, web), or a chat channel (an authorised origin, by its address). */
export type SpineViewer={kind:'owner'}|{kind:'origin';address:OriginAddress};

// ---- adapters (contract only; see docs/workspace-projects.md §7) ----

/** The worktree a conversation should get: deterministic from the workspace and the conversation, so every caller plans the same one. */
export interface WorktreePlan {sessionId:string;workspaceId:string;root:string;path:string;branch:string;base:string}
export function worktreeBranch(sessionId:string):string{return 'agentos/session-'+sessionId.replace(/-/g,'').slice(0,12);}
/**
 * Git adapter: makes a planned worktree real. Called outside any database transaction; must be idempotent (the same plan again
 * returns the same worktree) and must not touch the root's working tree or index.
 */
export interface WorkspaceGitAdapter {ensureWorktree(plan:WorktreePlan):Promise<{path:string;branch:string}>}
/** Picker adapter (a UI): what it reads and calls. All of it is in the CLI routes; a picker never decides identity itself. */
export interface WorkspacePickerSource {
 resolve(request:WorkspaceResolveRequest):Promise<WorkspaceResolution>;
 link(request:z.input<typeof WorkspaceLinkRequest>):Promise<WorkspaceResolution>;
 sessions(project:string,workspaceId?:string):Promise<ProjectSessionList>;
}
/**
 * Upload adapter: where a file given to a conversation of a project belongs. The spine only names the scope; storing and
 * transferring are the adapter's. `checkoutPath` is null when the conversation has no folder on the Control machine (remote
 * workspace, chat origin): the adapter must then keep the file in its own store and never write to a client path.
 */
export interface UploadScope {projectId:string;sessionId:string;workspaceId:string|null;originId:string|null;checkoutPath:string|null}

/** Owner-only presentation data returned with the web chat's unarchived session list. */
export const ProjectSidebar=z.object({
 projects:z.array(z.object({id:z.uuid(),name:z.string(),orchestratorSessionId:z.uuid(),category:z.string().optional(),categoryKey:z.string().optional()})),
 groups:z.record(z.uuid(),z.uuid()),
 suggestions:z.record(z.uuid(),z.uuid()).optional(),
});
export type ProjectSidebar=z.infer<typeof ProjectSidebar>;
export const ProjectSidebarReorder=z.object({projectId:z.uuid(),beforeId:z.uuid(),after:z.boolean().optional()}).strict();
export const ProjectSidebarMove=z.object({projectId:z.uuid().nullable()}).strict();

export const ProjectSidebarResolve=z.object({name:z.string().trim().min(1).max(80),cwd:z.union([WorkspacePath,z.string().max(workspaceProjectLimits.rootMax).regex(/^~(?:\/[^\0-\x1f]*)?$/)])}).strict();
export const ProjectSidebarStart=z.object({key:z.uuid()}).strict();

/** Owner-facing messenger discovery and rollout status. */
export const MessengerProjectPlatform=z.enum(['discord','slack','telegram']);
export const MessengerProjectList=z.object({state:z.enum(['pending','active','undone']),undoable:z.boolean(),preview:z.object({version:z.string(),items:z.array(z.object({key:z.string(),name:z.string(),category:z.string(),platform:MessengerProjectPlatform,
 action:z.enum(['create','link','conflict']),projectId:z.uuid().nullable(),projectName:z.string(),workDir:z.string().nullable().optional(),conflict:z.string().nullable(),sessions:z.array(z.object({id:z.uuid(),title:z.string()})),
}))}).nullable().optional(),channels:z.array(z.object({
 key:z.string(),platform:MessengerProjectPlatform,teamId:z.string(),channelId:z.string(),name:z.string(),category:z.string(),present:z.boolean(),optedOut:z.boolean(),conflict:z.string().nullable(),projectId:z.uuid().nullable(),
}))});
export type MessengerProjectList=z.infer<typeof MessengerProjectList>;
