import type {BranchItem} from './agent-chat-branch-model.ts';
import {ExternalModelSummary,ModelReply,ModelReplySummary,ReportedReply,ReplyPurpose,externalToolReply,externalToolSource,sumModelReplies} from '@agent-os/contracts/native-reply';
import {z} from 'zod';
import {NativeAttachment,NativeEvent,NativeQuestion,NativeRunState,NativeSessionDetail,NativeToolSources,NativeWorktreeInfo,nativeTerminalStates,type NativeRun} from '@agent-os/contracts/native-agent';
import {NativeCompactionFailure,NativeCompactionRecord} from '@agent-os/contracts/native-compaction';
import {StudioSavedEvent} from '@agent-os/contracts/studio';
import {handoffNotice} from '@agent-os/contracts/native-activity';
import {isQuietCompletion,isQuietWake,wakeOf,type NativeWake} from '@agent-os/contracts/native-wake';

const count=z.number().int().nonnegative();
const replyField=z.unknown().optional();
const text=z.object({text:z.string(),reply:replyField});
const tool=z.object({source:z.literal('antigravity-cli').optional().catch(undefined),toolCallId:z.string(),name:z.string()});
/** Fields a newer server may add to a payload: kept as they come and read leniently (see `textOf`), so a malformed one never drops the event. */
const extra=z.unknown().optional();
/** The envelope is the shared contract; each type's payload is checked on top of it so a malformed step is dropped, not rendered. */
export const ConsoleEvent=NativeEvent.and(z.discriminatedUnion('type',[
 z.object({type:z.literal('run.queued'),payload:z.object({position:count,waitReason:z.string().optional(),waitSetting:z.literal('agent.limits.concurrentMainRuns').optional().catch(undefined)})}),
 z.object({type:z.literal('run.started'),payload:z.object({model:z.string().nullable(),engine:extra,effort:extra,tier:extra,connectionLabel:extra,auto:extra})}),
 z.object({type:z.literal('message.delta'),payload:text}),
 // Reasoning the model showed: `final` closes it, `redacted` says the provider kept it hidden.
 z.object({type:z.literal('message.thinking'),payload:z.object({text:z.string(),final:extra,redacted:extra})}),
 z.object({type:z.literal('message.final'),payload:text}),
 // What the agent said before its tools in the same reply: its own bubble in the conversation (`web:false`: the owner switched it off).
 z.object({type:z.literal('message.interim'),payload:z.object({text:z.string(),web:extra,reply:replyField})}),
 z.object({type:z.literal('tool.start'),payload:tool.extend({input:z.unknown()})}),
 z.object({type:z.literal('tool.result'),payload:tool.extend({isError:z.boolean(),durationMs:count.nullable(),summary:z.string(),sources:z.unknown().optional(),exitCode:extra,hook:extra,reply:replyField,reportedReply:extra,externalName:extra,externalFailed:extra})}),
 z.object({type:z.literal('run.usage'),payload:z.object({contextTokens:count,contextWindow:count,totalTokens:count,turns:count,reply:replyField,changeReason:extra,provisional:z.boolean().optional()})}),
 z.object({type:z.literal('run.aux_reply'),payload:z.object({reply:extra,purpose:extra})}),
 z.object({type:z.literal('run.steered'),payload:z.object({text:z.string(),attachments:z.array(NativeAttachment).optional().catch(undefined),sender:z.string().max(100).optional().catch(undefined),wake:extra})}),
 z.object({type:z.literal('session.titled'),payload:z.object({title:z.string()})}),
 // A child agent's failed attempt starting again: every field is optional, a malformed one is left out of what is shown.
 z.object({type:z.literal('run.retry'),payload:z.object({attempt:extra,of:extra,reason:extra,model:extra,effort:extra,tier:extra,connectionLabel:extra,ladder:extra,kind:extra,change:extra})}),
 // A run moving to the next model of its fallback chain (native-failover.ts): `text` is the one-line notice shown in the conversation.
 z.object({type:z.literal('run.failover'),payload:z.object({text:extra,model:extra,reason:extra,from:extra,to:extra,kind:extra,tier:extra,change:extra})}),
 // The conversation's model (or the effort) changed while the run works (native-model-switch.ts): pending, applied from a turn, cancelled, failed.
 z.object({type:z.literal('run.model_changed'),payload:z.object({state:extra,text:extra,from:extra,to:extra,effort:extra,turn:extra,reason:extra})}),
 // The four counts are required. The rest of a compaction record is optional and read on its own when the timeline is built (a
 // malformed field is left out there): a schema that changes a value cannot be intersected with the envelope's payload.
 z.object({type:z.literal('run.compacted'),payload:z.object({summarizedMessages:count,contextBefore:count,contextAfter:count,contextWindow:count})}),
 z.object({type:z.literal('run.compaction_failed'),payload:z.object({reason:z.string()})}),
 // A child agent's isolated worktree (native-worktree.ts): read on its own when the tree is built, a malformed one is ignored.
 z.object({type:z.literal('run.worktree'),payload:z.record(z.string(),z.unknown())}),
 // A question asked without waiting, and a background tool call (native-async.ts): read leniently when the tree is built.
 z.object({type:z.literal('run.question'),payload:z.record(z.string(),z.unknown())}),
 z.object({type:z.literal('run.job'),payload:z.record(z.string(),z.unknown())}),
 // A waiting message edited or the queue reordered (native-queue-mode.ts): an edit's `text` replaces the queued run's prompt.
 // A conversation's goal changed or was evaluated, and the advisor's note (native-goals.ts): read leniently, shown as notices.
 z.object({type:z.literal('run.goal'),payload:z.record(z.string(),z.unknown())}),
 z.object({type:z.literal('run.advice'),payload:z.record(z.string(),z.unknown())}),
 // The run saved an artifact (studio-tools.ts): read on its own when the tree is built, a malformed one is left out.
 z.object({type:z.literal('artifact.saved'),payload:z.record(z.string(),z.unknown())}),
 z.object({type:z.literal('run.queue_changed'),payload:z.object({action:z.string(),text:z.string().optional().catch(undefined)})}),
 z.object({type:z.literal('run.finished'),payload:z.object({
  state:NativeRunState.refine(state=>nativeTerminalStates.includes(state)),
  errorCode:z.string().optional(),errorMessage:z.string().optional(),totalTokens:count,turns:count,replies:extra,quiet:z.boolean().optional(),
 })}),
]));
export type ConsoleEvent=z.infer<typeof ConsoleEvent>;

export const maxConsoleEvents=2000;

/**
 * A session snapshot as the server sent it. An event this web does not know (a type added to the server later, or a malformed
 * one) is dropped before the contract check, so it can never fail the whole snapshot; the stream skips such events the same way.
 */
const SessionPage=NativeSessionDetail.extend({before:z.string().nullable().optional(),events:z.array(z.unknown()).transform(items=>items.flatMap(item=>{
 const parsed=NativeEvent.safeParse(item);return parsed.success?[parsed.data]:[];
}))});
export type SessionDetail=z.infer<typeof SessionPage>;
export function parseSessionDetail(raw:unknown):SessionDetail{return SessionPage.parse(raw);}

const textOf=(value:unknown,max=200)=>typeof value==='string'&&value.trim()?(value.trim().length>max?value.trim().slice(0,max-1)+'…':value.trim()):undefined;
const monitorStats=(value:unknown):MonitorStats|undefined=>{
 if(typeof value!=='object'||value===null)return undefined;
 const record=value as Record<string,unknown>,filter=textOf(record.filter),until=countOf(record.until);
 return {lines:countOf(record.lines)??0,delivered:countOf(record.delivered)??0,batches:countOf(record.batches)??0,throttled:record.throttled===true,...until?{until}:{},...filter?{filter}:{}};
};
const countOf=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=0?value:undefined;
/** The model, reasoning effort, tier and account a run (or its latest retry) works with, as far as its events said. */
export interface RunAttempt {model?:string;engine?:string;effort?:string;tier?:string;connectionLabel?:string;/** Set after a retry: this attempt's number of how many. */attempt?:number;of?:number;/** A child's model ladder so far (agent.modelEscalation): "haiku·low → effort high → sonnet·medium". */ladder?:string;/** Why the start model was picked from the task: "자동: 난이도 moderate · 중요도 high → sonnet·high" (optional, native-task-class.ts). */auto?:string}
function attemptOf(payload:Record<string,unknown>):RunAttempt{
 const fields:RunAttempt={model:textOf(payload.model,120),engine:textOf(payload.engine,60),effort:textOf(payload.effort,40),tier:textOf(payload.tier,40),connectionLabel:textOf(payload.connectionLabel,120),attempt:countOf(payload.attempt),of:countOf(payload.of),ladder:textOf(payload.ladder,240),auto:textOf(payload.auto,240)};
 return Object.fromEntries(Object.entries(fields).filter(([,value])=>value!==undefined)) as RunAttempt;
}
/** The step a retry shows in its run: which attempt, with what, and why the one before failed. */
export function retrySummary(payload:Record<string,unknown>):string{
 const {attempt,of,model,effort,tier,connectionLabel,ladder}=attemptOf(payload),reason=textOf(payload.reason,200);
 return ['🔁 재시도'+(attempt!==undefined?' '+attempt+(of!==undefined?'/'+of:''):''),model,effort&&'effort '+effort,tier,connectionLabel,ladder&&'사다리 '+ladder,reason&&'이전 시도 실패: '+reason].filter(Boolean).join(' · ');
}
export interface ConsoleHistory {
 sessionId:string;
 lastSeq:number;
 truncated:boolean;
 forwarded?:z.infer<typeof NativeSessionDetail>['forwarded'];
 events:readonly ConsoleEvent[];
 runs:ReadonlyMap<string,NativeRun>;
 /** Independent of the latest SSE sequence: the cursor belongs to the oldest loaded chronological page. */
 page?:{before:string|null;rows:ReadonlyMap<string,number>;unread:ReadonlySet<string>};
}
type HistoryAction=
 |{type:'reset'}
 |{type:'snapshot';detail:SessionDetail}
 |{type:'older';detail:SessionDetail;requested:string}
 |{type:'event';event:ConsoleEvent};

/**
 * Run row implied by the events seen so far. A run that was never read from the server has an empty prompt until the next snapshot.
 * Only `run.queued` says a run waits: a run first seen from any other event (a message steered into it, a step) already works, so
 * it is never drawn as a waiting run of its own ("대기 중") while it goes on.
 */
function foldRun(current:NativeRun|undefined,event:ConsoleEvent):NativeRun{
 const run:NativeRun=current??{
  id:event.runId,sessionId:event.sessionId,parentRunId:event.parentRunId,role:event.role,
  prompt:'',state:event.type==='run.queued'?'queued':'running',finalText:null,errorCode:null,errorMessage:null,model:null,
  totalTokens:0,turns:0,createdAt:event.at,startedAt:null,finishedAt:null,attachments:[],
 };
 // A terminal state is final: a late or replayed event never reopens a finished run.
 if(nativeTerminalStates.includes(run.state))return run;
 switch(event.type){
  case 'run.queued':return event.payload.waitReason&&run.state==='queued'?{...run,waitReason:event.payload.waitReason,waitSetting:event.payload.waitSetting}:run;
  case 'run.started':return {...run,state:'running',waitReason:undefined,waitSetting:undefined,model:event.payload.model??run.model,startedAt:event.at};
  case 'message.final':return {...run,finalText:event.payload.text};
  case 'run.usage':return {...run,totalTokens:event.payload.totalTokens,turns:event.payload.turns};
  // A waiting message edited (here, in another window or the CLI) shows its new text.
  case 'run.queue_changed':return event.payload.action==='edited'&&event.payload.text!==undefined&&run.state==='queued'?{...run,prompt:event.payload.text}:run;
  case 'run.finished':{
   const {state,errorCode=null,errorMessage=null,totalTokens,turns,quiet}=event.payload;
   return {...run,state,errorCode,errorMessage,totalTokens,turns,quiet:quiet===true&&state==='succeeded',...quiet&&state==='succeeded'?{finalText:''}:{},finishedAt:event.at};
  }
  default:return run;
 }
}

/** Events that can come after a run ended (worktreeChanged, retitleChild, a card closed or answered later). */
const lateEvent=(event:ConsoleEvent)=>event.type==='run.worktree'||event.type==='session.titled'||event.type==='run.aux_reply'||event.type==='run.question'&&event.payload.state!=='asked';
/** How far a run has come: waiting, working, ended. A view never moves a run back. */
const stateRank=(state:NativeRun['state'])=>nativeTerminalStates.includes(state)?2:state==='running'?1:0;
/** Never replace a loaded page with a recent refetch. Events and rows have distinct identities and watermarks. */
function mergePage(previous:ConsoleHistory|null,detail:SessionDetail,older=false):ConsoleHistory{
 const history=previous?.sessionId===detail.session.id&&previous.page?previous:null;
 const runs=new Map(history?.runs),rows=new Map(history?.page?.rows),unread=new Set(history?.page?.unread);
 const bySeq=new Map(history?.events.map(event=>[event.seq,event]));
 for(const event of detail.events)if(!bySeq.has(event.seq)){
  const parsed=ConsoleEvent.safeParse(event);if(parsed.success)bySeq.set(event.seq,parsed.data);
 }
 const events=[...bySeq.values()].sort((a,b)=>a.seq-b.seq);
 const replaced=new Set<string>();
 for(const run of detail.runs){
  if((rows.get(run.id)??-1)>detail.lastSeq)continue;
  rows.set(run.id,detail.lastSeq);runs.set(run.id,run);unread.delete(run.id);replaced.add(run.id);
 }
 // Older HTTP responses may have been read just before newer live events arrived. Restore the portion after that read.
 if(replaced.size&&history)for(const event of events){
  if(event.seq>detail.lastSeq&&replaced.has(event.runId))runs.set(event.runId,foldRun(runs.get(event.runId),event));
 }
 const before=older||!history?detail.before??null:history.page!.before;
 return {sessionId:detail.session.id,lastSeq:Math.max(detail.lastSeq,history?.lastSeq??0),truncated:before!==null,
  ...history?.forwarded?{forwarded:history.forwarded}:{},...detail.forwarded?{forwarded:detail.forwarded}:{},events,runs,page:{before,rows,unread}};
}
/**
 * Idempotent by `seq`: duplicates and anything not newer than the last applied event are ignored, so a reconnect that
 * replays old events, or a snapshot that raced a live event, can never move the view backwards.
 */
export function consoleHistoryReducer(history:ConsoleHistory|null,action:HistoryAction):ConsoleHistory|null{
 if(action.type==='reset')return null;
 if(action.type==='older')return history?.sessionId===action.detail.session.id&&history.page?.before===action.requested?mergePage(history,action.detail,true):history;
 if(action.type==='snapshot'&&(action.detail.before!==undefined||history?.sessionId===action.detail.session.id&&history.page))return mergePage(history,action.detail);
 if(action.type==='snapshot'){
  const {session,runs,events,lastSeq,truncated,forwarded}=action.detail;
  if(history&&history.sessionId===session.id&&lastSeq<history.lastSeq){
   // The stream is already ahead of this snapshot, so its state is kept. A run the stream only knew from events has no prompt yet;
   // take that from the snapshot, or the prompt would never arrive while events keep coming. A run the snapshot shows further on
   // (started, or ended: a terminal state is final) takes that state too, so a run whose start or end the stream missed (a stream
   // that came back after a restart) never stays "대기 중" or "작업 중".
   let runs:Map<string,NativeRun>|undefined;
   for(const row of action.detail.runs){
    const known=history.runs.get(row.id),ahead=known&&stateRank(row.state)>stateRank(known.state);
    // A rewind or a branch switch (native-branch.ts) hides or brings back runs without an event: the snapshot says which.
    const folded=(known?.rewoundAt??null)!==(row.rewoundAt??null);
    if(known&&known.prompt!==''&&!ahead&&!folded)continue;
    runs??=new Map(history.runs);
    const base=known??row,progressed=ahead?{state:row.state,startedAt:row.startedAt??base.startedAt,finishedAt:row.finishedAt,finalText:row.finalText??base.finalText,errorCode:row.errorCode,errorMessage:row.errorMessage,totalTokens:Math.max(row.totalTokens,base.totalTokens),turns:Math.max(row.turns,base.turns),model:row.model??base.model}:{};
    runs.set(row.id,{...base,...progressed,prompt:row.prompt,createdAt:row.createdAt,parentRunId:row.parentRunId,role:row.role,...row.sender?{sender:row.sender}:{},...row.wake?{wake:row.wake}:{},...row.attachments?.length?{attachments:row.attachments}:{},rewoundAt:row.rewoundAt??null,rewindId:row.rewindId??null});
   }
   return runs||forwarded?{...history,...runs?{runs}:{},...forwarded?{forwarded}:{}}:history;
  }
  // A main session's snapshot also carries its sub-sessions' runs and events: a child run's steps belong when its parent run does.
  const known=new Set(runs.map(run=>run.id)),kept:ConsoleEvent[]=[];
  for(const event of events.slice(-maxConsoleEvents)){
   const parsed=ConsoleEvent.safeParse(event);
   if(parsed.success&&(event.sessionId===session.id||event.parentRunId!==null&&known.has(event.parentRunId)))kept.push(parsed.data);
  }
  return {sessionId:session.id,lastSeq,...forwarded?{forwarded}:{},truncated:truncated||events.length>maxConsoleEvents,events:kept,runs:new Map(runs.map(run=>[run.id,run]))};
 }
 if(!history)return history;
 const {event}=action;
 if(history.page){
  // The paged stream is already scoped by the server, even when the event's parent is on an unloaded page.
  const events=history.events,last=events.at(-1)?.seq??0;
  let index=events.length;
  if(event.seq<=last){
   let low=0,high=index;
   while(low<high){const mid=(low+high)>>>1;if(events[mid]!.seq<event.seq)low=mid+1;else high=mid;}
   index=low;if(events[index]?.seq===event.seq)return history;
  }
  const current=history.runs.get(event.runId),unread=!history.page.rows.has(event.runId)&&!history.page.unread.has(event.runId)
   ?new Set(history.page.unread).add(event.runId):history.page.unread;
  const run=(!current&&lateEvent(event))||event.seq<=(history.page.rows.get(event.runId)??0)||index<events.length&&events.slice(index).some(later=>later.runId===event.runId)
   ?current:foldRun(current,event);
  return {...history,lastSeq:Math.max(history.lastSeq,event.seq),events:[...events.slice(0,index),event,...events.slice(index)],
   runs:!run||run===current?history.runs:new Map(history.runs).set(event.runId,run),page:unread===history.page.unread?history.page:{...history.page,unread}};
 }
 // The viewed session's own steps, or a sub-session's: those of a child agent whose parent run this view holds.
 if(event.seq<=history.lastSeq||event.sessionId!==history.sessionId&&!(event.parentRunId!==null&&history.runs.has(event.parentRunId)))return history;
 const current=history.runs.get(event.runId);
 // What is said about a run after it ended (its worktree merged or removed, its final title, a card closing or answered) is no sign
 // that a run the view does not know works: drawn from it, an ended sub-agent showed "작업 중" below its parent until a reload.
 if(!current&&lateEvent(event)){
  const overflow=history.events.length===maxConsoleEvents,events=overflow?history.events.slice(1):history.events.slice();
  events.push(event);
  return {...history,lastSeq:event.seq,events,truncated:history.truncated||overflow};
 }
 const run=foldRun(current,event);
 const overflow=history.events.length===maxConsoleEvents;
 const events=overflow?history.events.slice(1):history.events.slice();
 events.push(event);
 return {...history,lastSeq:event.seq,runs:run===current?history.runs:new Map(history.runs).set(event.runId,run),events,truncated:history.truncated||overflow};
}

export interface ToolStep {kind:'tool';id:string;name:string;source?:'antigravity-cli'|undefined;state:'running'|'done'|'failed';input?:unknown;todoSnapshot?:unknown;summary?:string;durationMs?:number|null;sources?:NativeToolSources;/** When the call started, and a command's exit code. */startedAt?:string;exitCode?:number;/** What lifecycle hooks said about the call (docs/hooks.md), one line. */hook?:string}
export interface TextStep {kind:'text';id:string;text:string}
/** Reasoning the model showed while it worked: `live` while more of it streams, `hidden` when the provider kept it hidden. */
export interface ThinkingStep {kind:'thinking';id:string;text:string;live:boolean;hidden:boolean}
/** A message the owner sent while the run worked. */
export interface OwnerStep {kind:'owner';id:string;text:string;attachments?:NativeAttachment[];/** When it was sent, and who sent it from a chat channel (absent: the owner here). */at?:string;sender?:string;/** AgentOS put it in, and why: shown as one line, never as somebody's words. */wake?:NativeWake}
/** A context compaction at the point it happened (or an attempt that failed): shown as a notice in the conversation. */
export interface CompactionStep {kind:'compaction';id:string;at:string;record?:NativeCompactionRecord;failure?:NativeCompactionFailure}
/** A notice in the conversation where it happened: a switch to another model after errors ("⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환"), with why. */
export interface NoticeStep {kind:'notice';id:string;text:string;at:string;detail?:string;/** Shown as a folded line whose detail opens on a click (the advisor's note). */fold?:boolean;external?:ExternalStep}
/** An artifact the run created or saved a new version of (docs/artifacts.md): a card that opens it. */
export interface ArtifactStep {kind:'artifact';id:string;at:string;saved:StudioSavedEvent}
export interface ReplyStretch {kind:'reply';id:string;reason?:string;turns:ModelReply[]}
export interface ExternalStep {kind:'external';id:string;source:'advisor'|'mcp'|'a2a'|'neon'|'worker'|'cli';state:'running'|'done'|'failed';body?:string;sourceName?:string;reply?:ModelReply;reportedModel?:string;reported?:ReportedReply;durationMs?:number|null}
export type TimelineStep=ReplyStretch|ExternalStep|TextStep|ToolStep|OwnerStep|CompactionStep|ThinkingStep|NoticeStep|ArtifactStep;
/** A question asked with ask_user (waiting in its call or with wait:false): waiting while nobody answered, then where its answer went ("run": into the working run, "next": it started the next run). */
export interface AsyncAskView {askId:string;state:'waiting'|'answered'|'closed';delivered?:'run'|'next';refused?:number;
 /** The question as asked (a confirmation card has no ask_user step of its own, so the conversation draws it from here). */question?:NativeQuestion;
 /** Closed without an answer (its run ended, or nobody answered in time): what its card says now. */note?:string;
 /** Where a confirmation card comes from (conversation, sub-agent, run), and once answered what was chosen and by whom. */source?:string;answer?:string;by?:string;trial?:string;
 /** Answered by a typed chat message, not on the card (native-chat-answer.ts). */via?:'chat'}
/** A tool call made with background:true, as its newest `run.job` said. */
/** What a monitor (exec with `monitor`) saw and delivered so far. */
export interface MonitorStats {lines:number;delivered:number;batches:number;throttled:boolean;until?:number;filter?:string}
export interface JobView {/** The call that started it; its row in the conversation sits there. */toolCallId?:string;command?:string;/** How it ended, in words. */note?:string;monitor?:MonitorStats;detached?:boolean;jobId:string;tool:string;label:string;state:'running'|'succeeded'|'failed'|'cancelled';startedAt:string;durationMs?:number;summary?:string;runId:string;/** A command that moved here from the foreground because a message arrived (native-async.ts). */handedOff?:boolean;/** After a restart of AgentOS: taken over, ended by it, or run again (native-durable-jobs.ts). */recovered?:boolean;interrupted?:boolean;reruns?:number}
export interface RunView {
 run:NativeRun;
 /** What the agent said and did, in order. */
 timeline:TimelineStep[];
 /** Reply text still arriving; empty once the run is terminal. */
 streaming:string;
 children:RunView[];
 replies?:ModelReplySummary[];
 externalReplies?:ExternalModelSummary[];
 reportedReply?:ReportedReply;
 finalReply?:ModelReply;
 /** What the run works with: from `run.started`, then from its newest `run.retry`. Absent when no event said. */
 attempt?:RunAttempt;
 /** The child's isolated worktree (branch, changed files, the diff once it ended), from its newest `run.worktree`. */
 worktree?:NativeWorktreeInfo;
 /** Questions this run asked without waiting, by the id of their ask_user step. */
 asks?:Record<string,AsyncAskView>;
 /** Its background jobs, oldest first. */
 jobs?:JobView[];
}

/** The end of a reasoning the conversation keeps: what streams last is what the agent thinks now. */
export const maxThinkingShown=20_000;
/** A reasoning step still open is closed by what follows it (a message, a tool call, the end of the run). */
function closeThinking(timeline:TimelineStep[]){const last=timeline.at(-1);if(last?.kind==='thinking')last.live=false;}
/** Folds the retained events into per-run timelines and nests child agents under the run that started them. */
export function buildRunTree(history:ConsoleHistory):RunView[]{
 const folds=new Map<string,{timeline:TimelineStep[];pending:string;tools:Map<string,number>;attempt?:RunAttempt;worktree?:NativeWorktreeInfo;asks?:Record<string,AsyncAskView>;jobs?:Map<string,JobView>;stretch?:ReplyStretch;reason?:string;changeNotice?:string;replacedNotices?:Set<string>;finishedReplies?:ModelReplySummary[];externalReplies?:ExternalModelSummary[];reportedReply?:ReportedReply;answer?:{text:string;reply?:ModelReply};aux?:{reply:ModelReply;purpose:typeof ReplyPurpose._output}[]}>();
 for(const run of history.runs.values())folds.set(run.id,{timeline:[],pending:'',tools:new Map()});
 for(const event of history.events){
  const fold=folds.get(event.runId);
  if(!fold)continue;
  switch(event.type){
   case 'run.started':{const attempt=attemptOf(event.payload);if(Object.keys(attempt).length)fold.attempt=attempt;break;}
   case 'run.retry':{
    if(event.payload.change==='account')fold.reason=event.payload.kind==='quota'?'한도':event.payload.kind==='burst'?'순간 요청 제한':'연결 문제';
    if(event.payload.change==='model')fold.reason='대체 모델';
    // What the first attempt said streaming is dropped: the new attempt starts its reply again.
    fold.attempt={...attemptOf(event.payload),...fold.attempt?.auto?{auto:fold.attempt.auto}:{}};fold.pending='';
    fold.timeline.push({kind:'tool',id:'retry-'+event.seq,name:'run_retry',state:'done',summary:retrySummary(event.payload),durationMs:null});
    break;
   }
   case 'run.failover':{
    const target=event.payload.to as {model?:unknown}|undefined;
    const switchedModel=event.payload.change==='model'||(typeof target?.model==='string'&&target.model!==fold.stretch?.turns[0]?.model&&event.payload.change!=='account');
    fold.reason=switchedModel?'대체 모델':event.payload.kind==='quota'?'한도':event.payload.kind==='burst'?'순간 요청 제한':'연결 문제';
    // The run goes on with another model: what the failed attempt said streaming is dropped, and the run shows its new model.
    const text=textOf(event.payload.text,200),reason=textOf(event.payload.reason,300),model=textOf(event.payload.model,120);
    fold.pending='';if(model)fold.attempt={...fold.attempt,model};
    if(text){const id='failover-'+event.seq;fold.changeNotice=id;fold.timeline.push({kind:'notice',id,text,at:event.at,...reason?{detail:reason}:{}});}
    break;
   }
   case 'run.model_changed':{
    // Applied from a turn (or refused): a notice where it happened, and the run shows its new model. A pending one is the model button's.
    const state=textOf(event.payload.state,20),text=textOf(event.payload.text,200),reason=textOf(event.payload.reason,300);
    const to=event.payload.to&&typeof event.payload.to==='object'?textOf((event.payload.to as {model?:unknown}).model,120):undefined;
    if(state==='applied')fold.reason='소유자 변경';
    if(state==='applied'&&to)fold.attempt={...fold.attempt,model:to};
    if((state==='applied'||state==='failed')&&text){const id='model-'+event.seq;if(state==='applied')fold.changeNotice=id;fold.timeline.push({kind:'notice',id,text,at:event.at,...reason?{detail:reason}:{}});}
    break;
   }
   case 'run.goal':{
    // One line per evaluation round: "평가 중" is replaced by its result (same goal and round).
    const text=textOf(event.payload.text,240),goal=textOf(event.payload.goalId,40);
    if(!text)break;
    // The evaluation of a round (its "평가 중" line, then its result) is one line: the server names the round it evaluated.
    const round=countOf(event.payload.round),id='goal-'+(goal??'')+'-'+(round!==undefined?'round-'+round:'seq-'+event.seq);
    const next=textOf(event.payload.next,600),detail=[textOf(event.payload.summary,600),next&&'다음: '+next].filter(Boolean).join('\n');
    const step:NoticeStep={kind:'notice',id,text,at:event.at,...detail?{detail}:{}};
    const at=fold.timeline.findIndex(item=>item.kind==='notice'&&item.id===id);
    if(at>=0)fold.timeline[at]=step;else fold.timeline.push(step);
    break;
   }
   case 'run.advice':{
    const body=textOf(event.payload.advice,2000)??textOf(event.payload.text,200);
    const {data:reply}=ModelReply.safeParse(event.payload.reply);
    if(body){
     const id='advice-'+event.seq;
     fold.timeline.push({kind:'notice',id,text:textOf(event.payload.text,200)??body,at:event.at,fold:true,detail:body,external:{kind:'external',id,source:event.payload.source==='neon'?'neon':'advisor',state:'done',body,reply,reportedModel:textOf(event.payload.model)}});
    }
    break;
   }
   case 'run.usage':{
    const {data:reply}=ModelReply.safeParse(event.payload.reply);
    if(!reply||reply.stopReason==='error'||reply.stopReason==='aborted')break;
    const prior=fold.stretch?.turns.at(-1);
    // Each live usage sample replaces the previous snapshot of this reply (including the terminal sample).
    if(reply.turn!=null&&prior?.turn===reply.turn){fold.stretch!.turns[fold.stretch!.turns.length-1]=reply;break;}
    const last=fold.stretch?.turns[0];
    if(last&&last.model===reply.model&&last.provider===reply.provider&&last.connectionId===reply.connectionId&&last.connectionLabel===reply.connectionLabel&&last.effort===reply.effort)fold.stretch!.turns.push(reply);
    else{
     closeThinking(fold.timeline);
     const reason=last?(textOf(event.payload.changeReason)??fold.reason??(reply.requestedModel?'공급자 응답 모델 변경':'응답 경로 변경')):undefined;
     if(last&&fold.changeNotice)(fold.replacedNotices??=new Set()).add(fold.changeNotice);
     fold.stretch={kind:'reply',id:'reply-'+event.seq,reason,turns:[reply]};fold.timeline.push(fold.stretch);
    }
    delete fold.reason;delete fold.changeNotice;
    break;
   }
   case 'run.aux_reply':{
    const {data:reply}=ModelReply.safeParse(event.payload.reply),{data:purpose}=ReplyPurpose.safeParse(event.payload.purpose);
    if(reply&&purpose)(fold.aux??=[]).push({reply,purpose});
    break;
   }
   case 'run.finished':{
    fold.finishedReplies=z.array(ModelReplySummary).safeParse(event.payload.replies).data;
    fold.externalReplies=z.array(ExternalModelSummary).safeParse(event.payload.externalReplies).data;
    break;
   }
   case 'artifact.saved':{const saved=StudioSavedEvent.safeParse(event.payload);if(saved.success)fold.timeline.push({kind:'artifact',id:'artifact-'+event.seq,at:event.at,saved:saved.data});break;}
   case 'message.delta':fold.pending+=event.payload.text;break;
   case 'message.thinking':{
    const last=fold.timeline.at(-1),{text,final,redacted}=event.payload;
    const step:ThinkingStep=last?.kind==='thinking'&&last.live?last:{kind:'thinking',id:'think-'+event.seq,text:'',live:true,hidden:false};
    if(step!==last)fold.timeline.push(step);
    // Kept to its newest part: a long reasoning is read as it streams, not as a document.
    step.text=(step.text+text).slice(-maxThinkingShown);
    if(redacted===true&&!step.text.trim())step.hidden=true;
    if(final===true)step.live=false;
    break;
   }
   case 'message.final':case 'message.interim':{
    const {text}=event.payload;
    const reply=ModelReply.safeParse(event.payload.reply).data;
    if(text.trim())fold.answer={text,reply:reply?.stopReason==='error'||reply?.stopReason==='aborted'?undefined:reply};
    if(event.type==='message.final')fold.reportedReply=ReportedReply.safeParse(event.payload.reportedReply).data;
    closeThinking(fold.timeline);
    if(event.type==='message.final'||event.payload.web!==false&&text.trim())fold.timeline.push({kind:'text',id:'text-'+event.seq,text});
    fold.pending='';break;
   }
   case 'run.steered':{const wake=wakeOf(event.payload.wake,event.payload.sender,event.payload.text);fold.timeline.push({...wake?{wake}:{},kind:'owner',id:'owner-'+event.seq,text:event.payload.text,at:event.at,...event.payload.attachments?.length?{attachments:event.payload.attachments}:{},...event.payload.sender?{sender:event.payload.sender}:{}});break;}
   case 'tool.start':{
    const {toolCallId:id,name,input,source:toolSource}=event.payload;
    closeThinking(fold.timeline);
    const source=toolSource?undefined:externalToolSource(name);
    if(!fold.tools.has(id)){fold.tools.set(id,fold.timeline.length);fold.timeline.push(source?{kind:'external',id,source,state:'running',sourceName:source==='a2a'?textOf((input as {peer?:unknown}|null)?.peer,32):undefined}:{kind:'tool',id,name,input,source:toolSource,state:'running',startedAt:event.at});}
    break;
   }
   case 'tool.result':{
    // Malformed web sources are dropped on their own; the step they came with is still shown.
    const {toolCallId:id,name,isError,summary,durationMs}=event.payload,sources=NativeToolSources.safeParse(event.payload.sources),at=fold.tools.get(id),raw=event.payload.exitCode,hook=typeof event.payload.hook==='string'?event.payload.hook.slice(0,400):'',exitCode=typeof raw==='number'&&Number.isInteger(raw)?raw:undefined;
    const meta=event.payload.source?undefined:externalToolReply(event.payload);
    const step:ToolStep|ExternalStep=meta?{kind:'external',id,source:meta.source,body:summary,durationMs,state:isError||event.payload.externalFailed===true?'failed':'done',reply:meta.reply,reported:meta.reportedReply,sourceName:meta.sourceName}:{kind:'tool',id,name,summary,durationMs,source:event.payload.source,state:isError?'failed':'done',...Array.isArray(event.payload.todos)?{todoSnapshot:event.payload.todos}:{},...hook?{hook}:{},...sources.success?{sources:sources.data}:{},...exitCode!==undefined?{exitCode}:{}};
    if(at===undefined){fold.tools.set(id,fold.timeline.length);fold.timeline.push(step);}
    else {const previous=fold.timeline[at]!;fold.timeline[at]=previous.kind==='tool'&&step.kind==='tool'?{...previous,...step}:step;}
    break;
   }
   case 'run.compacted':{
    const parsed=NativeCompactionRecord.safeParse(event.payload),{summarizedMessages,contextBefore,contextAfter,contextWindow}=event.payload,record=parsed.success?parsed.data:{summarizedMessages,contextBefore,contextAfter,contextWindow};
    fold.timeline.push({kind:'compaction',id:'compact-'+event.seq,at:record.at??event.at,record});
    break;
   }
   case 'run.compaction_failed':{
    const parsed=NativeCompactionFailure.safeParse(event.payload),failure=parsed.success?parsed.data:{reason:String(event.payload.reason)};
    fold.timeline.push({kind:'compaction',id:'compact-'+event.seq,at:failure.at??event.at,failure});
    break;
   }
   case 'run.finished':fold.pending='';closeThinking(fold.timeline);break;
   case 'run.question':{
    const askId=textOf(event.payload.askId,40),state=event.payload.state;
    if(!askId)break;
    const asks=fold.asks??={};
    const toolCallId=textOf(event.payload.toolCallId,200);
    if(state==='asked'&&toolCallId){const asked=NativeQuestion.safeParse(event.payload.ask),source=textOf(event.payload.source,200);asks[toolCallId]={askId,state:'waiting',...asked.success?{question:asked.data}:{},...source?{source}:{}};break;}
    const entry=Object.values(asks).find(item=>item.askId===askId);
    if(!entry)break;
    if(state==='answered'){
     entry.state='answered';const delivered=event.payload.delivered;if(delivered==='run'||delivered==='next')entry.delivered=delivered;
     const answer=textOf(event.payload.answer,200),by=textOf(event.payload.answeredBy,100);
     if(answer)entry.answer=answer;if(by)entry.by=by;
     if(event.payload.via==='chat')entry.via='chat';
    }
    else if(state==='trial'&&entry.question?.automation){const note=textOf(event.payload.note,3000);if(note)entry.trial=note;}
    else if(state==='refused')entry.refused=(entry.refused??0)+1;
    else if(state==='closed'&&entry.state==='waiting'){entry.state='closed';entry.note=textOf(event.payload.note,300)||'⏹ 작업이 끝나 더 이상 필요 없음';}
    break;
   }
   case 'run.job':{
    const jobId=textOf(event.payload.jobId,40),state=event.payload.state;
    if(!jobId||!(state==='running'||state==='succeeded'||state==='failed'||state==='cancelled'))break;
    const jobs=fold.jobs??=new Map(),before=jobs.get(jobId),durationMs=countOf(event.payload.durationMs),summary=textOf(event.payload.summary,400);
    const handedOff=event.payload.handedOff===true||before?.handedOff===true;
    const recovered=event.payload.recovered===true||before?.recovered===true,interrupted=event.payload.interrupted===true||before?.interrupted===true,reruns=countOf(event.payload.reruns)??before?.reruns;
    const monitor=monitorStats(event.payload.monitor)??before?.monitor,command=textOf(event.payload.command,1000)??before?.command,note=textOf(event.payload.note,300)??before?.note,toolCallId=textOf(event.payload.toolCallId,200)??before?.toolCallId;
    jobs.set(jobId,{...monitor?{monitor}:{},...command?{command}:{},...note?{note}:{},...toolCallId?{toolCallId}:{},...event.payload.detached===true||before?.detached?{detached:true}:{},jobId,runId:event.runId,tool:textOf(event.payload.tool,60)??before?.tool??'tool',label:textOf(event.payload.label,200)??before?.label??'',state,startedAt:before?.startedAt??event.at,...durationMs!==undefined?{durationMs}:{},...summary?{summary}:{},...handedOff?{handedOff}:{},...recovered?{recovered}:{},...interrupted?{interrupted}:{},...reruns?{reruns}:{}});
    // Said in the conversation where it happened: the run moved its command aside to read the message that just arrived.
    if(handedOff&&!before&&state==='running')fold.timeline.push({kind:'notice',id:'handoff-'+event.seq,text:handoffNotice(textOf(event.payload.label,200)??'명령',jobId),at:event.at});
    break;
   }
   case 'run.worktree':{
    // A later event without the diff (merged, removed) keeps the diff the child ended with.
    const parsed=NativeWorktreeInfo.safeParse(event.payload);
    if(parsed.success){const before=fold.worktree;fold.worktree=parsed.data.patch===undefined&&before?.patch!==undefined?{...parsed.data,stat:before.stat,patch:before.patch,...before.truncated!==undefined?{truncated:before.truncated}:{}}:parsed.data;}
    break;
   }
  }
 }
 const views=new Map<string,RunView>();
 const ordered=history.page?[...history.runs.values()].sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||(a.id<b.id?-1:a.id>b.id?1:0)):history.runs.values();
 for(const run of ordered){
  const {timeline:steps,pending,attempt,worktree,asks,jobs,finishedReplies,externalReplies,aux,reportedReply,answer,replacedNotices}=folds.get(run.id)!;
  const terminal=nativeTerminalStates.includes(run.state);
  const timeline=(replacedNotices?steps.filter(step=>!replacedNotices.has(step.id)):steps).map(step=>terminal&&step.kind==='external'&&step.state==='running'?{...step,state:'failed' as const,body:'응답을 받기 전에 실행이 끝났습니다.'}:step);
  const replies=[...finishedReplies??sumModelReplies(timeline.flatMap(step=>step.kind==='reply'?step.turns.map(reply=>({reply})):[]))].filter(entry=>!entry.purpose);
  const auxiliary=sumModelReplies(aux??[]);
  for(const item of finishedReplies??[])if(item.purpose&&!auxiliary.some(entry=>entry.provider===item.provider&&entry.model===item.model&&entry.purpose===item.purpose))auxiliary.push(item);
  // The run row carries the final answer even when its event was trimmed away. A final answer that adds to the agent's last message
  // (the line about questions still waiting, native-async.ts) takes that message's place instead of repeating it.
  const missingFinal=!!run.finalText&&!timeline.some(step=>step.kind==='text'&&step.text===run.finalText);
  const lastText=missingFinal?timeline.findLastIndex(step=>step.kind==='text'):-1,extended=lastText>=0&&nativeTerminalStates.includes(run.state)&&run.finalText!.startsWith((timeline[lastText] as TextStep).text+'\n\n');
  if(extended)timeline[lastText]={...timeline[lastText] as TextStep,text:run.finalText!};
  const finalReply=answer?.reply&&(run.finalText===answer.text||run.finalText?.startsWith(answer.text+'\n\n'))?answer.reply:undefined;
  views.set(run.id,{run,timeline:missingFinal&&!extended?[...timeline,{kind:'text',id:'final-'+run.id,text:run.finalText!}]:timeline,streaming:nativeTerminalStates.includes(run.state)?'':pending,children:[],replies:[...replies,...auxiliary],...externalReplies?{externalReplies}:{},...reportedReply?{reportedReply}:{},...finalReply?{finalReply}:{},...attempt?{attempt}:{},...worktree?{worktree}:{},...asks?{asks}:{},...jobs?{jobs:[...jobs.values()]}:{}});
 }
 const roots:RunView[]=[];
 for(const view of views.values()){
  const parent=view.run.parentRunId?views.get(view.run.parentRunId):undefined;
  if(parent)parent.children.push(view);
  else roots.push(view);
 }
 return roots;
}

/** True when any run is known only from events and its prompt still has to be read from the server. */
export function needsSnapshot(history:ConsoleHistory|null){
 return history!==null&&[...history.runs.values()].some(run=>run.prompt==='');
}
/** The runs still waiting for their prompt, as one key: it changes whenever another run joins them, so a reload is asked for again. */
export const unreadRunsKey=(history:ConsoleHistory|null)=>history?.page?[...history.page.unread].sort().join(','):history?[...history.runs.values()].filter(run=>run.prompt==='').map(run=>run.id).sort().join(','):'';
/**
 * How full the conversation's context was after its latest model reply: the newest `run.usage` of a run this view shows at its
 * top level (a main session's own runs, or a sub-session's child run), not of the children nested under them.
 */
export function contextUsage(history:ConsoleHistory|null):{contextTokens:number;contextWindow:number}|null{
 if(!history)return null;
 for(let index=history.events.length-1;index>=0;index--){
  const event=history.events[index]!;
  if(event.type!=='run.usage')continue;
  const run=history.runs.get(event.runId);
  if(run&&(run.parentRunId===null||!history.runs.has(run.parentRunId)))return {contextTokens:event.payload.contextTokens,contextWindow:event.payload.contextWindow};
 }
 return null;
}

export const isBusy=(history:ConsoleHistory|null)=>history!==null&&[...history.runs.values()].some(run=>run.role==='main'&&!nativeTerminalStates.includes(run.state));

export function sessionTitle(prompt:string){
 const line=/\S[^\r\n]*/.exec(prompt)?.[0].trimEnd()??'';
 return line.length>60?line.slice(0,59)+'…':line||'새 대화';
}

/** Presentation only: retain every view and keep rewinds and ordinary messages as group boundaries. */
export function foldQuietWakes(items:readonly BranchItem<RunView>[]):(BranchItem<RunView>|{kind:'quiet';views:RunView[]})[]{
 const out:ReturnType<typeof foldQuietWakes>=[];
 for(const item of items){
  if(item.kind!=='turn'||item.view.run.role!=='main'||!isQuietWake(item.view.run.wake)||!isQuietCompletion(item.view.run)){out.push(item);continue;}
  const previous=out.at(-1);
  if(previous?.kind==='quiet')previous.views.push(item.view);
  else out.push({kind:'quiet',views:[item.view]});
 }
 return out;
}
