import {chatPlatformNames} from '@agent-os/contracts/native-chat-channels';
import {NativeRequester,type NativeRole} from '@agent-os/contracts/native-agent';
import type {RunRole} from '@agent-os/contracts/run-policy';
import type {StudioSavedEvent} from '@agent-os/contracts/studio';

/*
 * Who a native run works for. Each main run records the requester of the message it started from (`run.queued` payload) and of
 * every message steered into it (`run.steered` payload). A run that continues another one (after an upgrade restart, a checkpoint
 * answer, messages that arrived before its agent started) inherits the requester of the run it continues.
 *
 * Authority rule for changing AgentOS settings (agentos-settings.ts): allowed only when the run is a main run, the requester it
 * STARTED with is a manager (the web console owner, or a Discord user who is a manager both when the message arrived and now),
 * and no message from a non-manager was steered into the run since. Automations are never managers; sub-agents only read.
 */

/** Whether a requester counted as a manager when its message arrived (the console owner always does). */
export function wasManager(requester:NativeRequester|null|undefined):boolean{
 return requester?.kind==='owner'||(requester?.kind==='discord'||requester?.kind==='telegram'||requester?.kind==='slack'||requester?.kind==='googlechat')&&requester.manager;
}
/** A requester as stored in an event payload; anything unreadable is unknown (null). */
export function readRequester(value:unknown):NativeRequester|null{
 let raw=value;
 if(typeof raw==='string'){try{raw=JSON.parse(raw);}catch{return null;}}
 const parsed=NativeRequester.safeParse(raw);
 return parsed.success?parsed.data:null;
}
/**
 * How much a requester may do, as recorded (no allow lists at hand): owner 4, manager 3, automation 2, chat user 1, guest or unknown 0.
 * The run policy (run-policy.ts roleOf) decides with the lists; this only orders recorded requesters (docs/guest-safety.md §3.2).
 */
export function requesterRank(requester:NativeRequester|null|undefined):number{
 if(!requester)return 0;
 // A project's hand-over ranks like whom the handing run worked for, a step below when that was a manager (it never is one itself).
 if(requester.kind==='orchestrator')return Math.min(requesterRank(requester.on),2);
 if(requester.kind==='owner')return 4;
 if(requester.kind==='automation')return requester.untrusted===true?0:2;
 if(requester.kind==='mcp')return requester.trust==='trusted'?2:1;
 if(requester.guest===true)return 0;
 return requester.manager?3:1;
}
/**
 * The requester a continuing run inherits: the lowest of the run it continues (its own requester and everyone steered into it), the
 * first of them on a tie. With managers only this is that run's own requester; any non-manager steered in counts, as before.
 */
export function inherited(started:NativeRequester|null,steered:readonly (NativeRequester|null)[]):NativeRequester|null{
 let low=started;
 for(const item of steered)if(!wasManager(item)&&(wasManager(low)||requesterRank(item)<requesterRank(low)))low=item;
 return low;
}
/** "웹 콘솔 소유자", "Discord 사용자 123 (관리자)", "자동화 …": for tool results and the audit. */
export function requesterLabel(requester:NativeRequester|null|undefined):string{
 if(!requester)return '알 수 없는 요청자';
 if(requester.kind==='owner')return '웹 콘솔 소유자';
 if(requester.kind==='orchestrator')return '메인 오케스트레이터의 하달 ('+requesterLabel(requester.on)+')';
 if(requester.kind==='discord')return 'Discord 사용자 '+(requester.userId||'(ID 없음)')+(requester.manager?' (관리자)':'');
 if(requester.kind==='mcp')return '🔌 MCP 클라이언트 '+requester.name+(requester.trust==='trusted'?' (신뢰)':'');
 if(requester.kind==='telegram'||requester.kind==='slack'||requester.kind==='googlechat')return chatPlatformNames[requester.kind]+' 사용자 '+(requester.userId||'(ID 없음)')+(requester.manager?' (관리자)':'');
 return '자동화 '+requester.id;
}

/** What a tool built for one run may know about it (see NativeAgentService.runTools). */
export interface NativeRunContext {
 runId:string;
 sessionId:string;
 role:NativeRole;
 /** A sub-agent's main conversation (its session's parent) when known at the start of the run; a main run's is its own session. */
 mainSessionId?:string;
 /**
  * Who the run works for now: the requester it started with, and the first non-manager whose message was steered into it since
  * (`taintedBy` undefined: none; null: a message from someone unknown).
  */
 authority():{requester:NativeRequester|null;taintedBy:NativeRequester|null|undefined};
 /** Runs `job` once the run has finished (after its result is recorded); failures are reported, never thrown at the run. */
 afterRun(job:()=>Promise<void>):void;
 /** The run's effective role now (run-policy.ts: the lowest of everyone involved); absent in older wiring and tests. */
 runRole?():RunRole;
 /** Executable session transfer cannot reissue the owner authority of a tainted or relayed run. */
 transferBlocked?():boolean;
 /** Reading or messaging the owner's other conversations: as transferBlocked, but having read one of them does not count (native-safety.ts). */
 navigationBlocked?():boolean;
 wasSessionTransfer?():Promise<boolean>;
 /** Records that the run saved an artifact (event `artifact.saved`, the chat's card; studio-tools.ts). */
 artifactSaved?(event:StudioSavedEvent):Promise<void>;
 /** The folder the run works in (its worktree, a child's working directory, else the workspace), for project files such as .mcp.json. */
 cwd?:string;
 /** Server-owned settings confirmation; never exposed as a callable approval tool. */
 approveSetting?(card:{key:string;diff:string;ownerOnly:boolean},options:{toolCallId:string;signal?:AbortSignal|undefined}):Promise<boolean>;
 /** Asks whoever the run works for with the conversation's question card (main runs; an MCP server's elicitation): the answer, or null. */
 ask?(question:unknown,options:{toolCallId:string;signal?:AbortSignal|undefined}):Promise<string|null>;
 /** The permission mode's own answer to a question a tool is about to ask (full approves and records it, dontAsk refuses); null: ask. */
 confirmByMode?(tool:string,toolCallId:string,why:string):Promise<'approve'|'refuse'|null>;
 /** A one-time, owner-only confirmation card for the exact artifact delivery. */
 approveArtifactDelivery?(card:{summary:string;details:string},options:{toolCallId:string;signal?:AbortSignal|undefined}):Promise<boolean>;
}
