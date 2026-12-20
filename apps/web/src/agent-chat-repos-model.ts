import {z} from 'zod';

/**
 * The chat sidebar's 저장소 section (GET /api/native-agent/git/repos, apps/control/src/git-repos.ts): repositories AgentOS works in,
 * grouped by computer, each with its branch, commits ahead of and behind its upstream, uncommitted files and linked worktrees.
 * Read loosely: a newer server may add fields, an older one may lack some.
 */
const Compare=z.looseObject({ref:z.string(),label:z.string(),kind:z.string().catch('upstream')});
const count=z.number().int().nonnegative().nullable().catch(null);
const tree={
 id:z.string(),path:z.string(),name:z.string(),
 branch:z.string().nullable().catch(null),detached:z.boolean().catch(false),head:z.string().nullable().catch(null),upstream:z.string().nullable().catch(null),
 ahead:count,behind:count,against:z.string().nullable().catch(null),dirty:count,untracked:count,
 compare:Compare.nullable().catch(null),error:z.string().optional().catch(undefined),
};
export const RepoAgent=z.looseObject({sessionId:z.string().nullable().catch(null),parentSessionId:z.string().catch(''),title:z.string().catch(''),state:z.string().catch('')});
export const RepoWorktree=z.looseObject({...tree,copy:z.boolean().catch(false),missing:z.boolean().catch(false),/** Commits its original (the main working tree) made that it lacks. */behindOriginal:count,agent:RepoAgent.nullable().catch(null)});
export type RepoWorktree=z.infer<typeof RepoWorktree>;
export const Repo=z.looseObject({
 ...tree,host:z.string(),git:z.boolean().catch(true),
 lastCommit:z.looseObject({sha:z.string(),subject:z.string(),at:z.string()}).nullable().catch(null),
 sources:z.array(z.string()).catch([]),worktrees:z.array(RepoWorktree).catch([]),worktreesTruncated:z.boolean().catch(false),
});
export type Repo=z.infer<typeof Repo>;
export const RepoHost=z.looseObject({id:z.string(),label:z.string(),kind:z.string().catch('local'),online:z.boolean().catch(true),loading:z.boolean().catch(false),error:z.string().optional().catch(undefined)});
export type RepoHost=z.infer<typeof RepoHost>;
export const RepoList=z.looseObject({generatedAt:z.string().catch(''),hosts:z.array(RepoHost).catch([]),repos:z.array(Repo).catch([]),truncated:z.boolean().catch(false)});
export type RepoList=z.infer<typeof RepoList>;
/** A repository row or a worktree row: what the marks and the panel read. */
export type RepoTree=Repo|RepoWorktree;

export const RepoDiffFile=z.looseObject({path:z.string(),status:z.string().catch('changed'),added:z.number().nullable().catch(null),removed:z.number().nullable().catch(null),binary:z.boolean().catch(false)});
export type RepoDiffFile=z.infer<typeof RepoDiffFile>;
export const RepoDiff=z.looseObject({
 id:z.string(),path:z.string(),base:z.looseObject({ref:z.string(),sha:z.string(),mergeBase:z.string()}).nullable().catch(null),
 files:z.array(RepoDiffFile),added:z.number().catch(0),removed:z.number().catch(0),truncated:z.boolean().catch(false),
 patch:z.looseObject({path:z.string(),text:z.string(),truncated:z.boolean().catch(false)}).optional(),
});
export type RepoDiff=z.infer<typeof RepoDiff>;
export const RepoCommit=z.looseObject({sha:z.string(),subject:z.string(),author:z.string().catch(''),at:z.string(),unpushed:z.boolean().catch(false)});
export const RepoLog=z.looseObject({id:z.string(),commits:z.array(RepoCommit)});
export type RepoLog=z.infer<typeof RepoLog>;

/** The list is asked again this often while the window shows; less often while the section is folded. */
export const repoRefreshMs=30_000,repoFoldedRefreshMs=120_000;
export const repoQueryKey=['native-agent','git','repos'] as const;

/** Eight avatar fills, each dark enough for a white letter (5.2:1 or more); a name always gets the same one. */
export const avatarTones=8;
export function avatarTone(name:string):number{
 let hash=2166136261;
 for(const char of name){hash^=char.codePointAt(0)!;hash=Math.imul(hash,16777619);}
 return (hash>>>0)%avatarTones;
}
/** The letter in a repository's avatar: the first letter or digit of its name, upper case. */
export function avatarLetter(name:string):string{
 const first=[...name].find(char=>/[\p{L}\p{N}]/u.test(char));
 return (first??'?').toLocaleUpperCase();
}

export interface RepoGroup {host:RepoHost;repos:Repo[]}
/** Repositories under their computer, in the server's order; a computer with none is kept only to say it cannot be reached or is still being read. */
export function repoGroups(list:RepoList|undefined):RepoGroup[]{
 if(!list)return [];
 const known=new Set(list.hosts.map(host=>host.id));
 const hosts=[...list.hosts,...[...new Set(list.repos.map(repo=>repo.host))].filter(id=>!known.has(id)).map(id=>RepoHost.parse({id,label:id,kind:'dev'}))];
 return hosts.map(host=>({host,repos:list.repos.filter(repo=>repo.host===host.id)})).filter(group=>group.repos.length>0||group.host.kind!=='local'&&(!group.host.online||group.host.loading));
}
/** How many repositories there are at all; the section is hidden at zero. */
export const repoTotal=(list:RepoList|undefined)=>list?.repos.length??0;

/** Uncommitted entries of a tree (tracked changes and untracked files); null when they could not be read. */
export function dirtyCount(tree:RepoTree):number|null{
 return tree.dirty===null&&tree.untracked===null?null:(tree.dirty??0)+(tree.untracked??0);
}
const againstWords:Record<string,string>={upstream:'원격 추적 브랜치',main:'원본 작업 트리',base:'시작한 커밋'};
/** What a row says in full (its tooltip and accessible description). */
export function treeSummary(tree:RepoTree):string{
 const parts:string[]=[];
 if(tree.branch)parts.push((tree.detached?'분리된 HEAD ':'브랜치 ')+tree.branch);
 if('copy' in tree&&tree.copy)parts.push('폴더 복사본');
 if('git' in tree&&!tree.git)parts.push('git 저장소 아님');
 const against=tree.against?againstWords[tree.against]??tree.against:'',label=tree.compare?.label??'';
 if(tree.ahead)parts.push(`${against}${label&&tree.against!=='base'?'('+label+')':''}보다 ${tree.ahead}커밋 앞섬`);
 if(tree.behind)parts.push(`${against}${label&&tree.against!=='base'?'('+label+')':''}보다 ${tree.behind}커밋 뒤처짐`);
 const dirty=dirtyCount(tree);
 if(dirty)parts.push(`커밋하지 않은 변경 ${dirty}개`+(tree.untracked?` (새 파일 ${tree.untracked})`:''));
 if('missing' in tree&&tree.missing)parts.push('폴더가 없습니다');
 if(tree.error)parts.push(tree.error);
 return parts.join(' · ');
}
/** The name a worktree row shows: the sub-agent's task when AgentOS made it (its folder is a run id), else the folder. */
export const worktreeName=(tree:RepoWorktree)=>tree.agent?.title||tree.name;
/** Every row of the list by id (repositories and their worktrees), with the repository it belongs to. */
export function findTree(list:RepoList|undefined,id:string|null):{tree:RepoTree;repo:Repo;host:RepoHost|undefined}|null{
 if(!list||!id)return null;
 for(const repo of list.repos){
  const host=list.hosts.find(item=>item.id===repo.host);
  if(repo.id===id)return {tree:repo,repo,host};
  const tree=repo.worktrees.find(item=>item.id===id);
  if(tree)return {tree,repo,host};
 }
 return null;
}
/** The worktree AgentOS made for a sub-agent, found by its sub-session (or its folder). */
export function agentWorktree(list:RepoList|undefined,sessionId:string,dir?:string):RepoWorktree|null{
 if(!list)return null;
 for(const repo of list.repos)for(const tree of repo.worktrees)if(tree.agent?.sessionId===sessionId||dir!==undefined&&tree.path===dir)return tree;
 return null;
}

/** The section's remembered state: folded or not, and which repositories hide their worktrees. */
export const repoStateKey='agentos.chat.repos';
export interface RepoSectionState {open:boolean;folded:string[]}
export function readRepoState(raw:string|null):RepoSectionState{
 try{
  const value=JSON.parse(raw??'null') as {open?:unknown;folded?:unknown}|null;
  return {open:value?.open!==false,folded:Array.isArray(value?.folded)?value.folded.filter((item):item is string=>typeof item==='string').slice(0,200):[]};
 }catch{return {open:true,folded:[]};}
}

const statusWords:Record<string,string>={renamed:'이름 변경',added:'새 파일',modified:'수정',deleted:'삭제',untracked:'새 파일(추적 안 함)',changed:'변경'};
export const diffStatusLabel=(status:string)=>statusWords[status]??status;
