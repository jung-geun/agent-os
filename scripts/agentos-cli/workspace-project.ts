import {homedir} from 'node:os';
import {realpath} from 'node:fs/promises';
import {z} from 'zod';
import {ProjectSessionList,ProjectSessionOpened,WorkspaceResolution,type HarnessId,type ProjectSession,type ProjectWorkspace,type WorkspaceLocation,type WorkspaceProjectRef} from '@agent-os/contracts/workspace-projects';
import {canonicalRoot,localHostId,localHostLabel,neutralPlace} from '../../apps/control/src/workspace-host.ts';
import {ControlError,type ControlClient} from './client.ts';

/*
 * The terminal's side of the workspace project spine (docs/workspace-projects.md §5): the folder a terminal was opened in → the
 * project it is and that project's conversations from this folder. `startupWorkspace` is the one call the TUI makes at start.
 *
 * It only tells; it never opens, resumes or creates a conversation. The caller decides what to attach to from `sessions` (the
 * conversations of THIS project started from THIS folder), so a terminal is never attached to whatever conversation was used last
 * anywhere. Home (and the file system root) is neutral: no project, no request to Control that could create one.
 */

type Caller=Pick<ControlClient,'call'>;
export type StartupWorkspace=
 /** Home, the file system root, an AgentOS private folder, or projects are off: the terminal belongs to no project. */
 |{kind:'neutral';reason:'home'|'root'|'protected'|'disabled'|'restricted'|'missing';detail?:string}
 /** The folder's project, and the project's conversations started from this folder, newest first (possibly none). */
 |{kind:'project';created:boolean;project:WorkspaceProjectRef;workspace:ProjectWorkspace;sessions:ProjectSession[]}
 /** Several projects have this folder: none was chosen. `linkWorkspace` with one of `candidates` settles it. */
 |{kind:'ambiguous';root:string;candidates:WorkspaceProjectRef[];location:WorkspaceLocation}
 /** The terminal is on another machine than Control (or create was off) and the folder is linked to nothing. Nothing was created. */
 |{kind:'unbound';root:string;remote:boolean;location:WorkspaceLocation}
 /** A Control from before the spine (no route), or one that did not answer: start as terminals did before, without a project. */
 |{kind:'unavailable';reason:'old-control'|'error';detail:string};

export interface StartupOptions {
 /** The folder (default: where the terminal is). */
 cwd?:string;
 /** The home directory (default: this account's). */
 home?:string;
 env?:NodeJS.ProcessEnv;
 /** false: never create a project for a new folder, only look. */
 create?:boolean;
}
/** Where this terminal is, as its own machine sees it; null: the folder does not exist. */
export async function clientLocation(options:StartupOptions={}):Promise<{location:WorkspaceLocation;neutral:'home'|'root'|null}|null>{
 const found=await canonicalRoot(options.cwd??process.cwd());
 if(!found)return null;
 const home=await realpath(options.home??homedir()).catch(()=>options.home??homedir());
 return {neutral:neutralPlace(found.cwd,home),location:{hostId:await localHostId(options.env),hostLabel:localHostLabel(),cwd:found.cwd,home,...found.kind==='git'?{gitRoot:found.root}:{}}};
}
/**
 * The project of the folder this terminal is in and its conversations there. Call once at start, before choosing a conversation.
 * Idempotent: a new folder gets its project on the first call and the same one ever after.
 */
export async function startupWorkspace(client:Caller,options:StartupOptions={}):Promise<StartupWorkspace>{
 const here=await clientLocation(options);
 if(!here)return {kind:'neutral',reason:'missing'};
 if(here.neutral)return {kind:'neutral',reason:here.neutral};
 let answer:WorkspaceResolution;
 try{answer=await client.call('POST','/api/cli/workspace/resolve',WorkspaceResolution,{location:here.location,create:options.create??true});}
 catch(error){
  if(error instanceof ControlError&&error.status===404&&error.code==='not_found')return {kind:'unavailable',reason:'old-control',detail:error.message};
  if(error instanceof ControlError&&error.code==='workspace_not_found')return {kind:'neutral',reason:'missing',detail:error.message};
  return {kind:'unavailable',reason:'error',detail:error instanceof Error?error.message:'알 수 없는 오류'};
 }
 if(answer.state==='neutral')return {kind:'neutral',reason:answer.reason,...answer.detail?{detail:answer.detail}:{}};
 if(answer.state==='bound')return {kind:'project',created:answer.created,project:answer.project,workspace:answer.workspace,sessions:answer.sessions};
 if(answer.state==='ambiguous')return {kind:'ambiguous',root:answer.root,candidates:answer.candidates,location:here.location};
 return {kind:'unbound',root:answer.root,remote:!answer.onControl,location:here.location};
}
/** Links the folder to a project the owner chose (an ambiguous or a remote folder); then `startupWorkspace` answers `project`. */
export async function linkWorkspace(client:Caller,location:WorkspaceLocation,project:string):Promise<StartupWorkspace>{
 const answer=await client.call('POST','/api/cli/workspace/link',WorkspaceResolution,{location,project});
 if(answer.state!=='bound')throw new Error('폴더를 프로젝트에 연결하지 못했습니다.');
 return {kind:'project',created:false,project:answer.project,workspace:answer.workspace,sessions:answer.sessions};
}
/** A project's conversations (all of them, or those of one workspace), newest first. */
export const projectSessions=(client:Caller,project:string,workspaceId?:string)=>client.call('GET','/api/cli/projects/'+encodeURIComponent(project)+'/sessions'+(workspaceId?'?workspace='+workspaceId:''),ProjectSessionList);
/** Starts a conversation of the project from a workspace; `key` makes a retried call return the same one. */
export const createProjectSession=(client:Caller,project:string,input:{workspaceId?:string;title?:string;harness?:HarnessId;key?:string}={})=>client.call('POST','/api/cli/projects/'+encodeURIComponent(project)+'/sessions',ProjectSessionOpened,input);
/** Opens a conversation again: renews its hold of the folder (or reports the worktree it was moved to) and records the harness. */
export const resumeProjectSession=(client:Caller,sessionId:string,input:{harness?:HarnessId;leaseSeconds?:number}={})=>client.call('POST','/api/cli/project-sessions/'+sessionId+'/resume',ProjectSessionOpened,input);
/** Gives the folder up when the terminal leaves the conversation. */
export const releaseProjectSession=(client:Caller,sessionId:string)=>client.call('POST','/api/cli/project-sessions/'+sessionId+'/release',z.object({released:z.boolean()}));

/** One line per conversation for a list in the terminal. */
export function sessionLines(items:readonly ProjectSession[]):string[]{
 if(!items.length)return ['이 폴더에서 시작한 대화가 없습니다.'];
 return items.map(item=>[item.sessionId.slice(0,8),item.lastUsedAt.slice(0,16).replace('T',' '),item.active?'[작업 중]':item.lastState?'['+item.lastState+']':'[새 대화]',item.title,
  item.harness?'하니스 '+item.harness:'',item.checkout.kind==='worktree'?'워크트리 '+item.checkout.branch:item.checkout.kind==='root'&&item.checkout.shared?'폴더 공유 중':''].filter(Boolean).join('  '));
}
