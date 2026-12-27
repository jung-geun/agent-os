import {z} from 'zod';
import {GitSourceId} from './git-sources.ts';

/*
 * 원격 저장소를 프로젝트로 (docs/git-sources.md "저장소를 프로젝트로 열기"): the owner picks a GitHub or GitLab repository of a registered
 * Git 소스, AgentOS clones it into the workspace and makes it a project, and the project's branch can be sent as a PR/MR.
 * Shared by the service (apps/control/src/remote-git-workspace.ts) and the web. Nothing here ever carries a token.
 */

export const RemoteGitProvider=z.enum(['github','gitlab']);
export type RemoteGitProvider=z.infer<typeof RemoteGitProvider>;

/** `owner/repo` or `group/sub/project`, without `.git`. */
export const RemoteGitRepoPath=z.string().trim().min(3).max(200).regex(/^[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)+$/,'저장소는 owner/repo 형태로 적습니다')
 .refine(value=>!value.split('/').some(part=>part==='.'||part==='..'||part.toLowerCase()==='.git')&&!/\.git$/i.test(value),'저장소 경로에 . 이나 .. , .git 은 쓸 수 없습니다');
/** A branch name git accepts (check-ref-format), never one that reads as an option. */
export const RemoteGitBranch=z.string().min(1).max(200)
 .refine(value=>!/[\s\u0000-\u001f\u007f~^:?*[\]\\]/.test(value)&&!/^[-/]|[/.]$|\.\.|\/\/|@\{|^@$/.test(value)&&!value.split('/').some(part=>part.startsWith('.')||part.endsWith('.lock')),'git이 받지 않는 브랜치 이름입니다');
export const RemoteGitSha=z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** Every failure is an AppError with one of these codes. */
export const remoteGitErrorCodes=[
 'source_not_found','source_unsupported','repository_not_allowed','repository_not_found','branch_not_found','auth_failed','permission_denied',
 'network_error','provider_error','git_failed','clone_not_found','clone_busy','folder_taken','project_unusable',
 'not_a_remote_project','target_protected','branch_moved','branch_diverged','nothing_to_send','repository_archived','request_busy',
] as const;
export type RemoteGitErrorCode=typeof remoteGitErrorCodes[number];

const ProjectRef=z.object({id:z.uuid(),name:z.string(),orchestratorSessionId:z.uuid()});
export type RemoteGitProjectRef=z.infer<typeof ProjectRef>;

export const RemoteGitClone=z.object({
 id:z.uuid(),source:GitSourceId,repository:RemoteGitRepoPath,branch:z.string(),full:z.boolean(),
 state:z.enum(['running','done','failed','cancelled']),
 /** check: is it here already; receive: objects from the host; files: writing the files; link: making the project. */
 phase:z.enum(['check','receive','files','link']),percent:z.number().int().min(0).max(100).nullable(),
 error:z.object({code:z.string(),message:z.string()}).nullable(),
 project:ProjectRef.nullable(),
 /** new: a new project; existing: the repository was already a project's. */
 opened:z.enum(['new','existing']).nullable(),
 /** The branch the folder is on, when it is not the one asked for (an existing clone is never switched). */
 currentBranch:z.string().nullable(),
 startedAt:z.string(),
});
export type RemoteGitClone=z.infer<typeof RemoteGitClone>;
export const RemoteGitCloneStart=z.object({source:GitSourceId,repository:RemoteGitRepoPath,branch:RemoteGitBranch,
 /** The branch's whole history instead of its newest commit. */
 full:z.boolean().optional(),name:z.string().trim().min(1).max(80).optional()}).strict();

export const RemoteGitSources=z.object({
 sources:z.array(z.object({id:GitSourceId,name:z.string(),host:z.string(),provider:RemoteGitProvider,
  /** Why it cannot be used here (an SSH key source has no API access…); null: usable. */
  problem:z.string().nullable()})),
 /** A clone that is still going on: the dialog shows it again after it was closed. */
 running:RemoteGitClone.nullable(),
});
export type RemoteGitSources=z.infer<typeof RemoteGitSources>;

const Page=z.coerce.number().int().min(1).max(1000).optional(),Query=z.string().trim().max(100).optional();
export const RemoteGitRepositoryQuery=z.object({source:GitSourceId,query:Query,page:Page}).strict();
export const RemoteGitRepository=z.object({path:RemoteGitRepoPath,defaultBranch:z.string().nullable(),private:z.boolean(),archived:z.boolean(),
 /** The project that has it already. */
 project:ProjectRef.nullable()});
export type RemoteGitRepository=z.infer<typeof RemoteGitRepository>;
export const RemoteGitRepositoryList=z.object({items:z.array(RemoteGitRepository),nextPage:z.number().int().nullable()});
export type RemoteGitRepositoryList=z.infer<typeof RemoteGitRepositoryList>;
export const RemoteGitBranchQuery=z.object({source:GitSourceId,repository:RemoteGitRepoPath,query:Query,page:Page}).strict();
export const RemoteGitBranchList=z.object({defaultBranch:z.string().nullable(),items:z.array(z.object({name:z.string(),protected:z.boolean()})),nextPage:z.number().int().nullable()});
export type RemoteGitBranchList=z.infer<typeof RemoteGitBranchList>;

/** A project's git state, read on this computer only. `git` null: the project's folder is not the top of a git repository. */
export const RemoteGitProject=z.object({git:z.object({
 branch:z.string().nullable(),
 /** Changed and new files not committed yet; null: could not be read in time. */
 changed:z.number().int().nullable(),
 /** Null when its origin is no registered GitHub/GitLab source. */
 remote:z.object({source:GitSourceId,host:z.string(),provider:RemoteGitProvider,repository:z.string()}).nullable(),
 /** The current branch matches the source's protected rules. */
 protected:z.boolean(),
 /** Local branches that may be sent, the current one first. */
 branches:z.array(z.string()),
}).nullable()});
export type RemoteGitProject=z.infer<typeof RemoteGitProject>;

const Title=z.string().trim().min(1).max(250),Body=z.string().max(20_000);
/** What the owner sees and edits before a PR/MR is made; making it needs the same repository, branch and commit. */
export const RemoteGitRequestDraft=z.object({provider:RemoteGitProvider,host:z.string(),repository:RemoteGitRepoPath,branch:z.string(),head:RemoteGitSha,base:z.string(),
 title:z.string(),body:z.string(),
 /** Commits the base does not have, as far as this computer knows; null: unknown. */
 commits:z.number().int().nullable(),changed:z.number().int().nullable(),
 /** An open request from this branch to `base`: sending adds the new commits to it. */
 existing:z.object({number:z.number().int(),url:z.string()}).nullable()});
export type RemoteGitRequestDraft=z.infer<typeof RemoteGitRequestDraft>;
export const RemoteGitRequestDraftQuery=z.object({branch:RemoteGitBranch}).strict();
export const RemoteGitRequestCreate=z.object({repository:RemoteGitRepoPath,branch:RemoteGitBranch,head:RemoteGitSha,base:RemoteGitBranch,title:Title,body:Body}).strict();
export const RemoteGitRequestResult=z.object({number:z.number().int(),url:z.string(),
 /** False: an open one for the same branches was there, and got the new commits. */
 created:z.boolean()});
export type RemoteGitRequestResult=z.infer<typeof RemoteGitRequestResult>;
