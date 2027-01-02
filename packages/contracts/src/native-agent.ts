import {AutomationApprovalCard} from './automation-approval.ts';
import {z} from 'zod';
import {isCompactLog} from './native-compaction.ts';
import {compactAtRange} from './native-context.ts';
import {NativeFallbacks} from './native-failover.ts';
import {PermissionMode} from './permission-mode.ts';
import {NativeForkOrigin} from './native-branch.ts';
import {SshAlias} from './remote-hosts.ts';
import {NativeWake} from './native-wake.ts';

/** Where Control itself runs. It decides how far the native agent may reach, never the agent or a channel. */
export const NativeEnvironmentKind=z.enum(['container','vm','bare_metal']);
/** `host`: the whole machine Control runs on (VM or bare metal). `workspace`: only the agent workspace (container, or owner-restricted). */
export const NativeScope=z.enum(['host','workspace']);
export const NativeEnvironment=z.object({
 kind:NativeEnvironmentKind,
 evidence:z.array(z.string().max(200)).max(8),
 scope:NativeScope,
 workspaceRoot:z.string().min(1),
 /** True when the owner lowered a host-wide scope to the workspace. The owner can never raise a container above `workspace`. */
 restrictedByOwner:z.boolean(),
}).strict();
export type NativeEnvironment=z.infer<typeof NativeEnvironment>;

export const NativeRole=z.enum(['main','coding','task']);
export type NativeRole=z.infer<typeof NativeRole>;
export const NativeRunState=z.enum(['queued','running','succeeded','failed','cancelled','interrupted']);
export type NativeRunState=z.infer<typeof NativeRunState>;
export const nativeTerminalStates:readonly NativeRunState[]=['succeeded','failed','cancelled','interrupted'];
export const NativeChannel=z.enum(['console','discord']);

/** How hard a reasoning model thinks before it answers. Models without reasoning ignore it. */
export const NativeEffort=z.enum(['off','minimal','low','medium','high','xhigh']);
export type NativeEffort=z.infer<typeof NativeEffort>;
/**
 * What the owner set for the reasoning effort: `auto` (the default) lets each model use its own default level, any other value is
 * an explicit level. Either way a run uses `effectiveEffort` of it for its model, so a level the model lacks never reaches it.
 */
export const NativeEffortSetting=z.enum(['auto',...NativeEffort.options]);
export type NativeEffortSetting=z.infer<typeof NativeEffortSetting>;

/** What a model says about reasoning: whether it reasons, the levels it supports (`efforts`) and its own default level, as far as known. */
export interface EffortModel {reasoning?:boolean|undefined;efforts?:readonly string[]|undefined;defaultEffort?:string|undefined}
const effortLevels=NativeEffort.options;
const isEffort=(value:unknown):value is NativeEffort=>typeof value==='string'&&(effortLevels as readonly string[]).includes(value);
/**
 * The levels a model supports, from its provider metadata (the rule pi-ai applies): none but `off` without reasoning; a level the
 * model's `thinkingLevelMap` maps to null is unsupported; `xhigh` only when the map names it.
 */
export function supportedEfforts(model:{reasoning:boolean;thinkingLevelMap?:Partial<Record<string,string|null>>|undefined}):NativeEffort[]{
 if(!model.reasoning)return ['off'];
 return effortLevels.filter(level=>{const mapped=model.thinkingLevelMap?.[level];return mapped!==null&&(level!=='xhigh'||mapped!==undefined);});
}
/** The levels a listed model can use: its `efforts` when known, else every level for a reasoning (or unknown) model and only `off` without reasoning. */
export function effortsOf(model:EffortModel|undefined):readonly NativeEffort[]{
 if(model?.reasoning===false)return ['off'];
 const known=model?.efforts?.filter(isEffort)??[];
 return known.length?known:effortLevels;
}
/** `level` when allowed, else the nearest allowed level, looking up first (more thinking), then down. */
export function clampEffort(level:NativeEffort,allowed:readonly NativeEffort[]):NativeEffort{
 if(allowed.includes(level))return level;
 const index=effortLevels.indexOf(level);
 for(let next=index+1;next<effortLevels.length;next++)if(allowed.includes(effortLevels[next]!))return effortLevels[next]!;
 for(let next=index-1;next>=0;next--)if(allowed.includes(effortLevels[next]!))return effortLevels[next]!;
 return allowed[0]??'off';
}
/** The level a model uses when the owner leaves it on `auto`: its own default when its metadata names one, else `medium` for a reasoning model and `off` for one without. */
export function defaultEffort(model:EffortModel|undefined):NativeEffort{
 if(model?.reasoning===false)return 'off';
 return clampEffort(isEffort(model?.defaultEffort)?model.defaultEffort:'medium',effortsOf(model));
}
/** The level a run on `model` really uses for the `setting`: the model's default for `auto`, else the setting clamped to what the model supports. */
export function effectiveEffort(setting:NativeEffortSetting,model:EffortModel|undefined):NativeEffort{
 if(model?.reasoning===false)return 'off';
 return setting==='auto'?defaultEffort(model):clampEffort(setting,effortsOf(model));
}
/**
 * What an effort select offers beside 자동 and which value it shows. A model the list does not know (still loading, retired) offers no
 * level of its own, but the saved one stays visible: runs keep using it, and shown as 자동 it could not be set back to 자동.
 */
export function effortSelect(setting:NativeEffortSetting,model:EffortModel|undefined,cliDefault=false):{value:NativeEffortSetting;levels:readonly NativeEffort[]}{
 if(!model)return {value:setting,levels:setting==='auto'?[]:[setting]};
 if(cliDefault)return {value:'auto',levels:[]};
 return {value:setting==='auto'?'auto':effectiveEffort(setting,model),levels:effortsOf(model)};
}
/** "자동·medium", "high", or "xhigh→high" when the model cannot do the level set. */
export function effortText(setting:NativeEffortSetting,effective:NativeEffort):string{
 return setting==='auto'?'자동·'+effective:setting===effective?setting:setting+'→'+effective;
}
export const NativeConfig=z.object({
 enabled:z.boolean(),
 /** Central model connection (Settings → model connections) that every native run uses. */
 connectionId:z.uuid().nullable(),
 model:z.string().min(1).max(256).nullable(),
 /** Owner switch that lowers a VM or bare-metal install to the workspace. It has no effect in a container, which is always workspace-scoped. */
 restrictToWorkspace:z.boolean(),
 /** `auto` unless the owner picked a level; a config without the field (older installs) also means `auto`. */
 effort:NativeEffortSetting.default('auto'),
 /** Priority processing, where the model's API offers it (OpenAI Responses and ChatGPT/Codex). Other models run as usual. */
 fast:z.boolean().default(false),
 /** Share of the model's context window at which a conversation is compacted automatically; absent: the default (native-context `defaultCompactAt`). */
 compactAt:z.number().min(compactAtRange.min).max(compactAtRange.max).optional(),
 /** The model failover chain (native-failover): absent = automatic, [] = off (same-model retries only), else the models in order. */
 fallbacks:NativeFallbacks.optional(),
}).strict();
export type NativeConfig=z.infer<typeof NativeConfig>;

/**
 * A recorded conversation. Main sessions are what a person talks to: a console conversation or a Discord channel.
 * A sub-session (`parentSessionId` set) records one child agent its main session's agent spawned; it takes no messages.
 */
/**
 * Where a chat-channel conversation lives and who wrote in it last: a Discord DM (with whom) or a server channel (which server
 * and channel). Recorded with each message from the channel; a session shows the latest.
 */
export const NativeOrigin=z.object({
 kind:z.enum(['dm','guild']),channelId:z.string().max(40),
 channelName:z.string().max(100).optional(),guildId:z.string().max(40).optional(),guildName:z.string().max(100).optional(),
 userId:z.string().max(40).optional(),userName:z.string().max(100).optional(),
 /** The chat platform when it is not Discord (absent: Discord). Telegram and Slack conversations are stored like Discord ones (session channel 'discord', ref 'telegram:…'/'slack:…'). */
 platform:z.enum(['telegram','slack','googlechat']).optional(),
 /** The sender is a guest: not on the allow list, let in by `<channel>.guestAccess` (docs/guest-safety.md §2). Their own session, chat only. */
 guest:z.literal(true).optional(),
 /**
  * The category the channel sits in, as Discord names it now. Only in responses (chat-place-names.ts fills it in, with the current
  * channel and server names, when a session is read); never written into an event, which older versions read with this strict shape.
  */
 categoryName:z.string().max(100).optional(),
}).strict();
export type NativeOrigin=z.infer<typeof NativeOrigin>;
/**
 * Who sent the instruction a main run works on (recorded as `requester` in its `run.queued` and `run.steered` payloads; absent in
 * older records, which count as unknown): the owner in the web console, a Discord user (and whether they were a manager when the
 * message arrived), or an automation. Only a manager's run may change AgentOS settings (see agentos-settings.ts).
 */
const requesterOwner=z.object({kind:z.literal('owner')}).strict();
const requesterDiscord=z.object({kind:z.literal('discord'),userId:z.string().max(40),manager:z.boolean(),guest:z.literal(true).optional()}).strict();
const requesterTelegram=z.object({kind:z.literal('telegram'),userId:z.string().max(40),manager:z.boolean(),guest:z.literal(true).optional()}).strict();
const requesterSlack=z.object({kind:z.literal('slack'),userId:z.string().max(40),manager:z.boolean(),guest:z.literal(true).optional()}).strict();
const requesterGoogleChat=z.object({kind:z.literal('googlechat'),userId:z.string().max(40),manager:z.boolean(),guest:z.literal(true).optional()}).strict();
/** `untrusted`: the run works on text from outside (a webhook, a feed) and is a guest (docs/hooks-webhooks.md): chat only unless the owner allowed more. */
const requesterAutomation=z.object({kind:z.literal('automation'),id:z.string().max(100),untrusted:z.literal(true).optional()}).strict();
/**
 * An external agent connected through AgentOS's MCP server (apps/control/src/mcp-agent.ts, docs/mcp-server.md): the client the owner
 * issued a token to, and the trust level the token had when the instruction arrived (the run policy reads the live one). Never the
 * owner and never a manager: no settings changes, and a `standard` client cannot approve a confirmation card.
 */
const requesterMcp=z.object({kind:z.literal('mcp'),clientId:z.string().max(40),name:z.string().max(80),trust:z.enum(['standard','trusted'])}).strict();
/** A person or automation: every requester except an orchestrator's hand-over. */
export const NativeDirectRequester=z.discriminatedUnion('kind',[requesterOwner,requesterDiscord,requesterTelegram,requesterSlack,requesterGoogleChat,requesterAutomation,requesterMcp]);
export type NativeDirectRequester=z.infer<typeof NativeDirectRequester>;
export const NativeRequester=z.discriminatedUnion('kind',[
 requesterOwner,requesterDiscord,requesterTelegram,requesterSlack,requesterGoogleChat,requesterAutomation,requesterMcp,
 /**
  * Work a main conversation handed to a project (docs/orchestrators.md §5.2, `project assign`): it counts with the role of `on`, the
  * requester the handing run worked for (never more), and never as a manager (no settings changes through a hand-over).
  */
 z.object({kind:z.literal('orchestrator'),sessionId:z.uuid(),runId:z.uuid(),on:NativeDirectRequester}).strict(),
]);
export type NativeRequester=z.infer<typeof NativeRequester>;
export const NativeSession=z.object({
 id:z.uuid(),title:z.string(),channel:NativeChannel,externalRef:z.string().nullable(),parentSessionId:z.uuid().nullable(),
 /** For a chat-channel session: where it lives (DM or server channel) and who wrote last. */
 origin:NativeOrigin.nullable().optional(),
 /** Immutable execution location, when chosen at creation. */
 executionHost:SshAlias.optional(),
 /** The model this conversation chose for itself; both null when it follows the agent's default (`NativeConfig`). */
 connectionId:z.uuid().nullable(),model:z.string().nullable(),
 /** The tool permission mode its runs use now (its own choice, else the owner's default agent.permissionMode); sub-sessions show their parent's. */
 permissionMode:PermissionMode.optional(),
 /** The conversation this one was forked from (native-branch.ts); absent or null for one that was not. */
 forkedFrom:NativeForkOrigin.nullable().optional(),
 /** When the owner pinned (listed first) or archived (hidden from the list, shown in the archive) the conversation; absent or null when not. */
 pinnedAt:z.string().nullable().optional(),archivedAt:z.string().nullable().optional(),
 createdAt:z.string(),updatedAt:z.string(),
}).strict();
export type NativeSession=z.infer<typeof NativeSession>;
/** Sets a conversation's own model, or clears it (both null) so it follows the default again. */
export const NativeSessionModel=z.object({connectionId:z.uuid().nullable(),model:z.string().min(1).max(256).nullable()}).strict()
 .refine(value=>(value.connectionId===null)===(value.model===null),{message:'connectionId and model are set together'});
/** A session as listed in the sidebar: who works in it, the state of its newest run and the start of its last message. */
/** What a listed session is besides its channel, for the small type symbol of the session list: an orchestrator project's
 * conversation, one an automation started, a sub-agent working in an isolated worktree, one an external agent started through MCP. Taken from the session row only. */
export const NativeSessionTrait=z.enum(['project','automation','worktree','mcp']);
export type NativeSessionTrait=z.infer<typeof NativeSessionTrait>;
/**
 * Work a conversation started that still runs although its last run may be over (apps/control native-background.ts): detached jobs, sub-agents
 * queued or running, and terminals its agents made that still work. Display only: it is not an active run for limits, updates or restarts.
 */
export const NativeBackgroundCounts=z.object({jobs:z.number().int().nonnegative(),agents:z.number().int().nonnegative(),terminals:z.number().int().nonnegative()}).strict();
export type NativeBackgroundCounts=z.infer<typeof NativeBackgroundCounts>;
export const NativeBackgroundItem=z.object({kind:z.enum(['job','agent','terminal']),id:z.string().max(200),
 /** The terminal's name, else its command; a job's label; a sub-agent's title. Masked, one line. */
 label:z.string().max(200),startedAt:z.string().nullable(),
 /** A sub-agent's own session, to open it. */
 sessionId:z.string().nullable(),
 /** A terminal's address and the command that attaches it. */
 address:z.string().nullable(),attach:z.string().nullable()});
export type NativeBackgroundItem=z.infer<typeof NativeBackgroundItem>;
/** GET /api/native-agent/sessions/:id/background. Not strict: a field a newer Control adds must not break an open page during an update. */
export const NativeSessionBackground=z.object({jobs:z.number().int().nonnegative(),agents:z.number().int().nonnegative(),terminals:z.number().int().nonnegative(),items:z.array(NativeBackgroundItem).max(50)});
export type NativeSessionBackground=z.infer<typeof NativeSessionBackground>;
/** "터미널 2개 · 하위 에이전트 1개"; '' for none. */
export const backgroundText=(work:NativeBackgroundCounts)=>[work.terminals?'터미널 '+work.terminals+'개':'',work.agents?'하위 에이전트 '+work.agents+'개':'',work.jobs?'작업 '+work.jobs+'개':''].filter(Boolean).join(' · ');
/**
 * `background` is absent when nothing runs, and sent only to a client that asks for it (`?background=1`): the schema is strict, so a page or TUI
 * from before this field would refuse the whole list during an update. An older Control ignores the question.
 */
export const NativeSessionSummary=NativeSession.extend({background:NativeBackgroundCounts.optional(),detached:z.boolean().optional(),role:NativeRole,lastState:NativeRunState.nullable(),preview:z.string().max(200),traits:z.array(NativeSessionTrait).max(4).optional()}).strict();
export type NativeSessionSummary=z.infer<typeof NativeSessionSummary>;

/** The query of both session lists (web and CLI). `background=1`: the client knows NativeSessionSummary.background. */
export const SessionListQuery=z.object({archived:z.enum(['hide','only']).default('hide'),background:z.enum(['0','1']).optional(),projects:z.enum(['0','1']).optional()});

/** Pictures the agent can be given with a message: what the model providers accept. */
export const nativeImageTypes=['image/png','image/jpeg','image/gif','image/webp'] as const;
/** Pictures are limited to `bytes`; any other file (document, text, code, archive) to `fileBytes`. The agent reads those by path with its tools. */
export const nativeAttachmentLimits={perMessage:10,bytes:5*1024*1024,fileBytes:20*1024*1024} as const;
/** Whether a stored attachment is a picture the model can be shown (as opposed to a file referenced by path). */
export const isNativeImage=(mimeType:string)=>(nativeImageTypes as readonly string[]).includes(mimeType);
/** A picture or file sent with a message (from Discord or the web chat), kept so the conversation shows what the agent was given. `mimeType` is what the bytes were checked to be. */
export const NativeAttachment=z.object({id:z.uuid(),name:z.string().min(1).max(200),mimeType:z.string().min(3).max(100).regex(/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/),bytes:z.number().int().positive().max(nativeAttachmentLimits.fileBytes)}).strict();
export type NativeAttachment=z.infer<typeof NativeAttachment>;
export const NativeRun=z.object({
 waitReason:z.string().max(200).optional(),
 waitSetting:z.literal('agent.limits.concurrentMainRuns').optional(),
 id:z.uuid(),sessionId:z.uuid(),parentRunId:z.uuid().nullable(),role:NativeRole,
 prompt:z.string(),state:NativeRunState,finalText:z.string().nullable(),quiet:z.boolean().optional(),
 errorCode:z.string().nullable(),errorMessage:z.string().nullable(),
 model:z.string().nullable(),totalTokens:z.number().int().nonnegative(),turns:z.number().int().nonnegative(),
 createdAt:z.string(),startedAt:z.string().nullable(),finishedAt:z.string().nullable(),
 /** Who sent the message the run started from, when it came from a chat channel (their Discord name); absent means the owner here. */
 sender:z.string().max(100).nullable().optional(),
 /** Why AgentOS itself started the run (native-wake.ts): its prompt is then a notice, not words of a person. */
 wake:NativeWake.nullable().optional(),
 /** Pictures sent with the prompt. */
 attachments:z.array(NativeAttachment).max(nativeAttachmentLimits.perMessage).default([]),
 /** When a rewind hid this message (native-branch.ts): it stays readable, folded, but is no longer in the model's context. */
 rewoundAt:z.string().nullable().optional(),
 /** The rewind that hid it, to bring its folded group back (POST …/branch). */
 rewindId:z.uuid().nullable().optional(),
}).strict();
export type NativeRun=z.infer<typeof NativeRun>;

/** One persisted step of a run. `seq` is global and strictly increasing, so `after=<seq>` resumes a stream without gaps. */
/**
 * `run.usage` follows every model reply: how full the conversation context is (`contextTokens` of `contextWindow`) and the run's totals so far.
 * `run.compacted` records an automatic context compaction: the oldest `summarizedMessages` became a summary, shrinking the context from about `contextBefore` to `contextAfter` tokens.
 * `run.steered` is a message the owner sent while the run worked: the agent reads it before its next model request. `session.titled` is the title a small model wrote for the conversation.
 */
/** `run.retry`: a child agent's attempt failed and it starts again with more reasoning effort, a stronger model or another account. */
/** `run.compacted` (automatic or `/compact`) carries a NativeCompactionRecord, `run.compaction_failed` a NativeCompactionFailure (native-compaction). */
/**
 * `message.interim` is what the agent said before it called tools in the same reply (`text`; `web:false` when the owner switched it off for
 * the web console, agent.interimMessages); the text a reply ends on is `message.final`. Both count as the agent's words.
 * `message.thinking` is reasoning the model showed while it worked, recorded in batches like `message.delta`: `text` adds to the
 * current reasoning, `final` closes it, `redacted` (with empty text) means the provider kept it hidden (encrypted, redacted, no summary).
 * It is never part of a final answer and never goes back into the model's context.
 */
/** `artifact.saved`: the run created an artifact or saved a new version of one (StudioSavedEvent in contracts/studio.ts), for the chat's card. */
export const NativeEventType=z.enum(['run.queued','run.started','message.delta','message.thinking','message.interim','message.final','tool.start','tool.result','run.usage','run.aux_reply','run.compacted','run.compaction_failed','run.steered','run.retry','run.failover','run.model_changed','session.titled','artifact.saved','run.finished','model.usage','run.worktree','run.question','run.job','safety.tool_blocked','safety.taint_confirm','safety.leak_blocked','safety.injection_suspected','run.merged','run.queue_changed','run.goal','run.mode','run.advice','run.repaired','safety.auto_mode','safety.permission_denied']);
/**
 * `run.question`: a question asked with ask_user (waiting in the call, or wait:false while the run goes on) or a confirmation card changed state: payload `askId`, `state` ("asked" with
 * `toolCallId` and `ask`; "answered" with `delivered` "run" (put into the working run) or "next" (started the next run), and `via` "chat" when a typed chat message answered it instead of its card (native-chat-answer.ts; optional, absent in older records); "refused"
 * when someone who may not answer it sent the answer). `run.job`: a background tool call (background:true) changed state: payload
 * `jobId`, `tool`, `label`, `toolCallId`, `state` (running, succeeded, failed, cancelled), `durationMs` once it ended; `handedOff`
 * when it is a foreground command that moved to the background because a user message arrived (native-async.ts Attention).
 */
/** `safety.*` (docs/guest-safety.md §5.3): a tool refused by the run policy, a confirmation asked after untrusted input, output the guard masked, a message that looks like an injection. Rule ids and counts only, never the original text. */
/**
 * `safety.auto_mode`: the auto mode classifier (auto-mode.ts) let a call through or left it to its card, and why;
 * `safety.permission_denied`: it refused a call, with the call as a card shows it (secrets hidden), the matched entry and the reason.
 * `run.repaired`: the provider refused a request (400 invalid_request_error) and the run sent the same context once more repaired
 * (apps/control native-request-repair.ts): payload `state` (succeeded: the conversation went on; failed: the run ended with the
 * provider's message), `providerMessage` (what the provider said, cleaned and masked), and what changed (`placeholders`,
 * `emptyBlocks`, `orphanCalls`, `orphanResults`, `moved`, `images`, `pointed`, `pointedFound`). Older generations skip it.
 */
/** `run.failover`: a run moved to the next model of its fallback chain (payload from/to model, kind, reason and the notice `text`). */
/**
 * `run.model_changed`: the conversation's model (or the effort) was changed while the run works (owner decision 2026-12-15: never refused,
 * applied from the next model request). Payload `state`: "pending" (chosen, the request in progress and its tool calls finish on the
 * old model), "applied" (from this request on: `turn` is the model call that uses it), "cancelled" (the pending change was taken back);
 * `from`/`to` {connectionId, model, name}, `effort` {from,to} when it changed, and the one-line notice `text`.
 */
/**
 * `run.goal`: the conversation's goal changed (native-goals.ts): payload `goalId`, `state` (active, evaluating, paused, done, stopped,
 * limit), `objective`, `until`, `iteration`/`maxIterations`, `summary` (the evaluator's one line), `next`, `cost`, and the notice `text`.
 * `run.advice`: the advisor's note put into the run's next turn: `text` (the notice), `advice`, `model`, `turn`, `cost` (USD, API-equivalent).
 */
/** `model.usage` is one model request's tokens, cost and timing (native-stats NativeModelUsage); it is journaled for 사용량 통계 only and never shown in a conversation. */
export type NativeEventType=z.infer<typeof NativeEventType>;
/**
 * `run.worktree`: a child agent works in an isolated git worktree (or, outside git, an APFS copy) of its directory — sent when it
 * is made, when the child ends (with commits, diff stat and a bounded patch), and when the parent merges or removes it.
 */
export const NativeWorktreeInfo=z.object({
 mode:z.enum(['git','copy']),state:z.enum(['active','finished','merged','removed']),
 branch:z.string().max(300).nullable(),dir:z.string().max(4096),repo:z.string().max(4096),base:z.string().max(64),snapshot:z.boolean(),
 files:z.number().int().nonnegative(),insertions:z.number().int().nonnegative(),deletions:z.number().int().nonnegative(),
 commits:z.array(z.object({sha:z.string().max(64),subject:z.string().max(200)}).strict()).max(20),
 /** `git diff --stat` and the patch (cut at about 48 KB, `truncated` then) of the child's changes. */
 stat:z.string().max(9000).optional(),patch:z.string().max(64*1024).optional(),truncated:z.boolean().optional(),
}).strict();
export type NativeWorktreeInfo=z.infer<typeof NativeWorktreeInfo>;
export const NativeEvent=z.object({
 seq:z.number().int().positive(),sessionId:z.uuid(),runId:z.uuid(),parentRunId:z.uuid().nullable(),role:NativeRole,
 type:NativeEventType,payload:z.record(z.string(),z.unknown()),at:z.string(),
}).strict();
export type NativeEvent=z.infer<typeof NativeEvent>;

/** A web page a tool looked at, as the page itself described it: untrusted text, never markup or instructions. */
export const NativeWebSource=z.object({url:z.string().min(1).max(2048),title:z.string().max(300)}).strict();
export type NativeWebSource=z.infer<typeof NativeWebSource>;
/**
 * Web material behind one tool result (`tool.result` payload `sources`): the page that was read and the outbound links
 * it listed, such as the results of a search page. Taken from the full result, which the event summary only previews.
 */
export const NativeToolSources=z.object({page:NativeWebSource.nullable(),links:z.array(NativeWebSource).max(40)}).strict();
export type NativeToolSources=z.infer<typeof NativeToolSources>;

/**
 * A question the main agent asks its owner (`ask_user` tool input). `text` takes a typed answer; `single` and `multi` offer
 * clickable choices, with `allowOther` adding a typed answer beside them. Bounds keep the whole input under the 4096-character
 * limit a recorded tool input has, so the conversation can always show the question in full.
 */
export const NativeQuestionKind=z.enum(['text','single','multi','poll','survey']);
export const NativeQuestionOption=z.object({label:z.string().trim().min(1).max(80),description:z.string().trim().max(160).optional()}).strict();
/**
 * Who answers in a chat channel with several people: `requester` (only whoever asked for the work; the default for a run a chat
 * user started), `private` (the same, and only they see the choices: the channel shows a card and the form opens for them alone),
 * `everyone` (every allowed user; the first answer counts, a poll or survey collects them all). The web console owner can always answer.
 */
export const NativeQuestionAudience=z.enum(['requester','private','everyone']);
/** One question of a survey: its label (a Discord form field label holds 45 characters), a hint shown inside the field, a long answer. */
export const NativeSurveyField=z.object({label:z.string().trim().min(1).max(45),hint:z.string().trim().max(100).optional(),long:z.boolean().optional(),optional:z.boolean().optional()}).strict();
export type NativeSurveyField=z.infer<typeof NativeSurveyField>;
export const nativePollMinutes={default:60,max:10080} as const;
export const nativeSurveyMinutes={default:1440,max:10080} as const;
/**
 * The tool call a confirmation card asks about (apps/control/src/native-safety.ts callDetail): the tool's name and its input as sent,
 * line breaks kept (an exec command whole, a file write's path and content, other tools' arguments as indented JSON). Longer than
 * nativeCallLimits.input it keeps its start and end around "…(중간 N자 생략)" (`truncated`); secret values are shown as "[가림]"
 * (`redacted`). Only shown: the card approves the real call, whatever this text says.
 */
export const nativeCallLimits={input:8000,impact:2000} as const;
export const NativeQuestionCall=z.object({tool:z.string().min(1).max(200),input:z.string().max(nativeCallLimits.input+200),impact:z.string().max(nativeCallLimits.impact).optional(),truncated:z.boolean().optional(),redacted:z.boolean().optional()}).strict();
export type NativeQuestionCall=z.infer<typeof NativeQuestionCall>;
const nativeQuestionShape={
 question:z.string().trim().min(1).max(300),
 kind:NativeQuestionKind,
 options:z.array(NativeQuestionOption).max(8).optional(),
 allowOther:z.boolean().optional(),
 placeholder:z.string().trim().max(80).optional(),
 audience:NativeQuestionAudience.optional(),
 /** poll: each voter may pick several options. */
 multiple:z.boolean().optional(),
 /** poll: the result names no voters. */
 anonymous:z.boolean().optional(),
 /** poll and survey: closes this many minutes after it is posted (defaults: poll 60, survey 1440), or earlier with 마감. */
 durationMinutes:z.number().int().min(1).max(10080).optional(),
 /** survey: the questions each person answers (1-5). */
 fields:z.array(NativeSurveyField).min(1).max(5).optional(),
 /**
  * ask_user only. Omitted or true (the default, except for poll and survey): the call waits for the answer in the run and returns
  * it as its result (up to agent.askWaitMinutes; then it returns "no answer yet" and the question stays open). false: the card goes
  * out and the run goes on at once; the answer is put into the run between its steps (or starts the next run once it ended).
  * (Before 2026-12 true ended the run; it now means the same as the default.)
  */
 wait:z.boolean().optional(),
};
const questionRules=(value:z.infer<z.ZodObject<typeof nativeQuestionShape>>,context:z.RefinementCtx)=>{
 const options=value.options??[];
 if((value.kind==='text'||value.kind==='survey')&&options.length)context.addIssue({code:'custom',path:['options'],message:'A '+value.kind+' question takes no options'});
 if(value.kind!=='text'&&value.kind!=='survey'&&options.length<2)context.addIssue({code:'custom',path:['options'],message:'A choice question needs at least 2 options'});
 if(new Set(options.map(option=>option.label)).size!==options.length)context.addIssue({code:'custom',path:['options'],message:'Option labels must be unique'});
 if(value.kind==='survey'&&!value.fields?.length)context.addIssue({code:'custom',path:['fields'],message:'A survey needs 1-5 fields'});
 if(value.kind!=='survey'&&value.fields)context.addIssue({code:'custom',path:['fields'],message:'Only a survey takes fields'});
 if(value.kind!=='poll'&&(value.multiple!==undefined||value.anonymous!==undefined))context.addIssue({code:'custom',path:['multiple'],message:'multiple and anonymous are for a poll'});
 if(value.kind!=='poll'&&value.kind!=='survey'&&value.durationMinutes!==undefined)context.addIssue({code:'custom',path:['durationMinutes'],message:'durationMinutes is for a poll or survey'});
 if((value.kind==='poll'||value.kind==='survey')&&value.allowOther)context.addIssue({code:'custom',path:['allowOther'],message:'allowOther is for single and multi questions'});
};
/** The ask_user tool input: what a model may ask (never a `call`, which only a confirmation card of AgentOS carries). */
export const NativeAskUserInput=z.object(nativeQuestionShape).strict().superRefine(questionRules);
/** A question as recorded and shown: the ask_user input, or a confirmation card with the `call` it asks about. */
export const NativeQuestion=z.object({...nativeQuestionShape,call:NativeQuestionCall.optional(),automation:AutomationApprovalCard.optional()}).strict().superRefine(questionRules);
export type NativeQuestion=z.infer<typeof NativeQuestion>;

/** Legacy event format. The live tool accepts patches, never replacement lists. */
export const NativeTodoStatus=z.enum(['pending','in_progress','completed']);
export const NativeTodo=z.object({content:z.string().trim().min(1).max(120),status:NativeTodoStatus,waitingOn:z.enum(['owner','work']).optional(),blockedReason:z.string().trim().min(1).max(200).optional(),nextStep:z.string().trim().min(1).max(200).optional(),/** What shows that it is done: a test result, a file, a commit, a PR. */evidence:z.string().trim().min(1).max(200).optional()}).strict();
export const NativeTodoList=z.object({todos:z.array(NativeTodo).max(20),dropped:z.array(z.object({content:z.string().trim().min(1).max(120),reason:z.string().trim().min(1).max(200)}).strict()).max(20).optional()}).strict().superRefine((value,context)=>{
 if(!value.todos.length&&!value.dropped?.length)context.addIssue({code:'custom',path:['todos'],message:'The list needs at least one item'});
 if(value.todos.filter(todo=>todo.status==='in_progress').length>1)context.addIssue({code:'custom',path:['todos'],message:'Only one item can be in_progress at a time'});
});
export type NativeTodo=z.infer<typeof NativeTodo>;
export type NativeTodoList=z.infer<typeof NativeTodoList>;
export const TodoId=z.string().regex(/^[0-9a-f]{32}$/);
const TodoFields=NativeTodo.omit({content:true}).partial().extend({
 waitingOn:NativeTodo.shape.waitingOn.unwrap().nullable().optional(),
 blockedReason:NativeTodo.shape.blockedReason.unwrap().nullable().optional(),
 nextStep:NativeTodo.shape.nextStep.unwrap().nullable().optional(),
}).strict();
const TodoReason=z.string().trim().min(1).max(200);
export const TodoRemovalCategory=z.enum(['obsolete','superseded-by','duplicate-of','user-requested','done-elsewhere']);
export const TodoCommand=z.union([
 z.object({todos:z.array(NativeTodo).max(20)}).strict(),
 z.discriminatedUnion('action',[
  z.object({action:z.literal('list'),offset:z.number().int().min(0).optional()}).strict(),
  z.object({action:z.literal('add'),items:z.array(z.object({content:NativeTodo.shape.content,parentId:TodoId.optional()}).strict()).min(1).max(20)}).strict(),
  z.object({action:z.literal('update'),id:TodoId,changes:TodoFields}).strict(),
  z.object({action:z.literal('defer'),id:TodoId,reason:TodoReason}).strict(),
  z.object({action:z.literal('resume'),id:TodoId}).strict(),
  z.object({action:z.literal('remove'),id:TodoId,category:TodoRemovalCategory,reason:TodoReason,relatedId:TodoId.optional()}).strict(),
 ]),
]);
export type TodoCommand=z.infer<typeof TodoCommand>;
/** What models are offered: one flat object, because model APIs refuse a tool schema whose root is a union. TodoCommand validates the call. */
export const TodoInput=z.object({
 action:z.enum(['list','add','update','defer','resume','remove']).optional(),
 todos:z.array(NativeTodo.omit({evidence:true})).max(20).optional(),
 offset:z.number().int().min(0).optional(),
 items:z.array(z.object({content:NativeTodo.shape.content,parentId:z.string().optional()}).strict()).min(1).max(20).optional(),
 id:z.string().optional(),changes:TodoFields.optional(),reason:TodoReason.optional(),category:TodoRemovalCategory.optional(),relatedId:z.string().optional(),
}).strict();

export const NativeStatus=z.object({
 maintenance:z.object({reason:z.string(),expiresAt:z.number().nullable(),retryable:z.boolean().optional()}).nullable().optional(),
 config:NativeConfig,
 environment:NativeEnvironment,
 /** Why a message cannot be accepted right now, or null when the agent is ready. */
 blocker:z.string().nullable(),
 limits:z.object({maxConcurrentMainRuns:z.number().int(),maxChildrenPerRun:z.number().int(),maxQueuedPerSession:z.number().int()}).strict(),
 /** The agent's long-term memory (Agent Vault): `off` when it is not installed on this machine. */
 memory:z.object({state:z.enum(['off','ready','unavailable']),detail:z.string().max(300)}).strict(),
}).strict();
export type NativeStatus=z.infer<typeof NativeStatus>;

/**
 * Commands the owner types as a message (`/model gpt-6.1`). Control answers them itself, in the conversation, without the
 * model; a message whose first word is not one of these (a path such as `/etc/hosts`) goes to the agent as usual.
 */
export const nativeCommands=[
 {name:'help',args:'',description:'쓸 수 있는 명령어를 봅니다'},
 {name:'btw',args:'<질문>',description:'하던 작업과 대화 기록을 건드리지 않고 곁가지로 묻습니다'},
 {name:'model',args:'[모델|default|cancel]',description:'이 대화의 모델을 보거나 바꿉니다 (작업 중이면 다음 턴부터)'},
 {name:'usage',args:'',description:'이 대화의 컨텍스트와 남은 사용량을 봅니다'},
 {name:'resources',args:'',description:'소유자의 클라우드 리소스와 예상 비용을 봅니다'},
 {name:'usages',args:'',description:'연결된 모든 프로바이더·계정의 구독 한도를 한눈에 봅니다'},
 {name:'stop',args:'',description:'이 대화에서 실행 중인 작업과 분리된 하위를 멈춥니다'},
 {name:'clear',args:'',description:'이 대화의 맥락을 비웁니다 (기록은 남습니다)'},
 {name:'effort',args:'[auto|off|minimal|low|medium|high|xhigh]',description:'추론 강도를 보거나 바꿉니다 (auto: 모델 기본값)'},
 {name:'fast',args:'[on|off]',description:'빠른 처리(우선 처리) 모드를 켜거나 끕니다'},
 {name:'sandbox',args:'[별칭|local]',description:'이 대화의 실행 컴퓨터를 보거나 다음 작업부터 바꿉니다'},
 {name:'mode',args:'[auto|manual|edits|plan|full [8h|morning|forever]]',description:'이 대화의 도구 실행 권한 모드를 보거나 바꿉니다 (plan: 계획만, full: 확인 없이 모두 실행)'},
 {name:'permissions',args:'[rm <id>|auto|blocked|approve <id>|setup]',description:'도구 허용 규칙(항상 허용·거절)과 자동 모드 분류기의 목록·최근 차단을 보고 바꿉니다'},
 {name:'compact',args:'[지시|log]',description:'이 대화의 컨텍스트를 지금 요약해 줄입니다 (log: 압축 기록)'},
 {name:'fork',args:'[메시지 번호]',description:'이 대화를 그 메시지까지(번호 없으면 끝까지) 새 대화로 복사합니다 · 모델 맥락 포함, 원래 대화는 그대로'},
 {name:'clone',args:'',description:'이 대화 전체를 새 대화로 복제합니다 (/fork 와 같음)'},
 {name:'rewind',args:'<메시지 번호> [code] [force]',description:'그 메시지 앞으로 대화를 되돌립니다 (뒤 메시지는 접혀 남음) · code: 에이전트가 고친 파일도 되돌림'},
 {name:'pin',args:'[off]',description:'이 대화를 목록 맨 위에 고정합니다 (off: 고정 해제)'},
 {name:'archive',args:'[off]',description:'이 대화를 목록에서 숨기고 보관함으로 옮깁니다 (off: 보관 해제) · 삭제는 웹·CLI에서'},
 {name:'tree',args:'',description:'이 대화의 메시지 번호·되감긴 구간·분기를 봅니다'},
 {name:'init',args:'[추가 지시]',description:'에이전트가 작업 폴더를 살펴 AGENTS.md(프로젝트 지침) 초안을 쓰게 합니다 (있으면 보완)'},
 {name:'style',args:'[이름|reset]',description:'이 대화의 출력 스타일을 보거나 바꿉니다 (default·concise·explanatory·learning·사용자 정의)'},
 {name:'new',args:'[제목]',description:'채널(Discord)에 새 세션을 열어 맥락 없이 다시 시작합니다 (이전 세션은 남습니다)'},
 {name:'sessions',args:'',description:'이 채널의 최근 세션 목록을 봅니다'},
 {name:'continue',args:'[메모]',description:'현재 세션에서 멈춘 작업을 이어서 진행합니다'},
 {name:'resume',args:'[메모|세션 id]',description:'멈춘 작업(중단·실패·취소)을 이어서 진행합니다 · 채널에서 세션 id를 주면 이전 세션으로 되돌립니다'},
 {name:'settings',args:'[frontier [off|allow|이름,…]]',description:'AgentOS 설정을 봅니다. 채팅 관리자는 고비용 모델을 켜거나 끌 수 있습니다.'},
 {name:'hooks',args:'',description:'수명주기 훅(유형·이벤트·출처) 목록과 승인 대기·최근 실행을 봅니다 (읽기 전용)'},
 {name:'agents',args:'',description:'하위 에이전트 정의(.claude/agents·.agents/agents·전역) 목록과 승인 상태를 봅니다 (읽기 전용)'},
 {name:'review',args:'[--base 브랜치|커밋..커밋|pr 번호|파일…] [--cross]',description:'작업 폴더의 변경(git diff)을 검토 전용 하위 에이전트가 읽고 심각도별로 보고합니다 (고치지 않음)'},
 {name:'diff',args:'',description:'이 대화에서 에이전트가 바꾼 파일과 git 변경 요약을 봅니다 (웹은 변경 사항 패널)'},
 {name:'later',args:'<내용>',description:'작업 중이면 지금 끼어들지 않고 끝난 뒤 새 턴으로 보냅니다 (줄 앞 >> 도 같음)'},
 {name:'now',args:'<내용>',description:'작업 중이면 다음 단계 전에 바로 끼어들어 전달합니다 (기본 방식이 "끝난 뒤"일 때)'},
 {name:'queue',args:'[clear|cancel <번호>]',description:'이 대화에서 대기 중인 메시지를 보거나 취소합니다'},
 {name:'preset',args:'<이름>',description:'저장된 프리셋(모델+추론+권한 조합)을 이 대화에 적용합니다'},
 {name:'goal',args:'[목표 [--until 조건] [--max N] [--time 2h] [--tokens 2m] | stop | pause | resume]',description:'목표를 주면 평가 모델이 완료라고 볼 때까지 실행마다 이어서 일합니다 (비우면 상태 · 소유자·관리자만)'},
 {name:'loop',args:'[<간격|횟수> <지시> | stop [번호|all]]',description:'이 대화에서 같은 지시를 간격(10m)·횟수(5x)대로 반복합니다 (비우면 목록 · 소유자·관리자만)'},
 {name:'neon',args:'[목표 | on | off | status | run | edit <번호> <할 일> | discard | cancel]',description:'Neon 오케스트레이터(Antigravity CLI)에게 계획만 받습니다 · 실행은 이 대화의 모델이 승인 뒤에 (소유자·관리자만)'},
 {name:'restart',args:'[confirm] [no-resume]',description:'AgentOS 전체를 다시 시작합니다 (소유자·관리자만, 확인 후 · 진행 중 작업은 재시작 뒤 이어서 실행)'},
] as const;
export type NativeCommandName=typeof nativeCommands[number]['name'];
/** The command a message asks for, or null when it is an ordinary message for the agent. */
export function parseNativeCommand(message:string):{name:NativeCommandName;args:string}|null{
 const match=/^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(message.trim());
 const command=match&&nativeCommands.find(item=>item.name===match[1]),args=(match?.[2]??'').trim();
 // A command without arguments followed by more words ("/clear the npm cache") is an instruction for the agent.
 return command&&(command.args||!args)?{name:command.name,args}:null;
}

/**
 * A side command answers at once beside the conversation, like a "btw": it is not recorded in the conversation, does not wait for
 * or interrupt the run in progress, and only the asker sees the answer. Reading commands are side commands; commands that change
 * a setting (`/model x`, `/effort x`, `/fast x`, `/mode x`, `/preset x`, `/style x`) are side commands too (owner, 2026-12-18): a setting
 * is not part of the conversation, so the change is answered to the asker only, never kept as a chat message; it is audited, the web
 * chip and the channel's status line show the new value. Commands that change the conversation itself (`/clear`, `/compact`) stay on record.
 */
/** Commands that read or change a setting (`/neon`: also the plan shown beside the conversation until it is run), with or without arguments: answered beside the conversation (isSideCommand). */
export const settingCommands:ReadonlySet<string>=new Set(['model','effort','fast','mode','preset','style','neon']);
export function isSideCommand(command:{name:NativeCommandName;args:string}):boolean{
 // `/queue` only lists; `/queue clear` and `/queue cancel <n>` change the queue, so they stay on record.
 if(command.name==='queue')return !command.args;
 // `/goal` and `/loop` without arguments only show the conversation's goal and loops (native-goals.ts).
 if(command.name==='goal'||command.name==='loop')return !command.args;
 if(command.name==='resources'||command.name==='help'||command.name==='usage'||command.name==='usages'||command.name==='settings'||command.name==='tree')return true;
 // `/permissions` only lists; `/permissions rm <id>` changes the rules, so it stays on record.
 if(command.name==='permissions')return !command.args;
 // Channel binding commands: answered beside the conversation (they act on the channel, not on a conversation's record).
 if(command.name==='new'||command.name==='sessions'||command.name==='resume'||command.name==='continue')return true;
 if(command.name==='btw')return command.args!=='';
 // `/compact log` only reads; `/compact` itself changes the conversation's context, so it stays on record.
 if(command.name==='compact')return isCompactLog(command.args);
 return settingCommands.has(command.name);
}
export const NativeSideRequest=z.object({message:z.string().trim().min(1).max(4000),sessionId:z.uuid().optional()}).strict();
/**
 * One choice of a model form (`/model` without a value in Discord): `value` is what follows `/model` to choose it ("default", or
 * "<provider>/<model id>"), `group` the provider it belongs to ("Claude · 계정 2개"), `current` marks what the conversation uses.
 */
export const NativeModelChoice=z.object({value:z.string().min(1).max(100),label:z.string().min(1).max(100),group:z.string().max(100),description:z.string().max(100),current:z.boolean()}).strict();
export type NativeModelChoice=z.infer<typeof NativeModelChoice>;
/**
 * One provider of the two-step model form: `value` is the provider part of `/model <provider>/<model>`, `label` its name with the
 * number of accounts, `current` marks the provider of the model the conversation uses, `models` its models in model-catalog order
 * (at most 25, the one in use always kept).
 */
export const NativeModelProvider=z.object({value:z.string().min(1).max(100),label:z.string().min(1).max(100),description:z.string().max(100),current:z.boolean(),models:z.array(NativeModelChoice).max(25)}).strict();
export type NativeModelProvider=z.infer<typeof NativeModelProvider>;
/** The reasoning effort as the conversation's model gets it: what is set, the level it becomes for the model, and the levels the model supports. */
export const NativeEffortView=z.object({setting:NativeEffortSetting,effective:NativeEffort,supported:z.array(NativeEffort).max(6),reasoning:z.boolean()}).strict();
export type NativeEffortView=z.infer<typeof NativeEffortView>;
/** How much of an account's quota is used: `ok`, `warn` (80% or more of a window), `exhausted` (spent or refused), `unknown` (never read). */
export const NativeUsageState=z.enum(['ok','warn','exhausted','unknown']);
export type NativeUsageState=z.infer<typeof NativeUsageState>;
/** One quota window as the provider reported it: "5h", "7d", "7d Opus" …; `resetsAt` in epoch seconds. */
export const NativeUsageWindow=z.object({key:z.string().max(40),label:z.string().max(40),usedPercent:z.number().min(0).max(100),resetsAt:z.number().nullable(),
 /** Length of the window in seconds (pace marker: quota-pace.ts). */windowSeconds:z.number().positive().nullable().optional()}).strict();
export type NativeUsageWindow=z.infer<typeof NativeUsageWindow>;
/** An account (connection) of a provider. `preferred`: the one the router would give the next run; `cooling`: skipped for a while after a quota error. */
export const NativeUsageAccount=z.object({connectionId:z.string().max(100),label:z.string().max(200),plan:z.string().max(100).nullable(),state:NativeUsageState,checkedAt:z.string().nullable(),windows:z.array(NativeUsageWindow).max(12),preferred:z.boolean(),cooling:z.boolean(),
 /** Account balancing (native-account-balancer.ts): the account's weight now, its share of new runs in %, and the owner's manual weight. */
 weight:z.number().min(0).optional(),share:z.number().min(0).max(100).optional(),manualWeight:z.number().min(0).max(10).optional(),
 /** Subscription (used first) or pay-per-use tier, and one line on why it weighs what it weighs (native-account-balancer.ts). */
 tier:z.enum(['subscription','api']).optional(),connectionKind:z.enum(['api','local','subscription','other']).optional(),why:z.string().max(200).optional(),
 /** Set while a recent request found the connection (or a model on it) broken and it is set aside (apps/control/src/provider-health.ts): why and until when. */
 issue:z.string().max(400).optional(),
 /**
  * Set when the windows come from a reading AgentOS keeps and this view does not wait for (the Antigravity CLI): `problem` says why there
  * are none. Read it through stored-quota.ts. Older clients refuse unknown fields, so HTTP answers carry it only on `storedQuota=1`.
  */
 stored:z.object({problem:z.string().max(300).nullable()}).strict().optional()}).strict();
export type NativeUsageAccount=z.infer<typeof NativeUsageAccount>;
export const NativeUsageProvider=z.object({key:z.string().max(200),name:z.string().max(200),state:NativeUsageState,accounts:z.array(NativeUsageAccount).max(50),
 /** Display-only, not an account or part of provider state. The same reading appears under Claude and OpenAI. */
 sharedQuota:z.object({source:z.literal('antigravity'),checkedAt:z.string(),windows:z.array(NativeUsageWindow).max(12)}).strict().optional()}).strict();
export type NativeUsageProvider=z.infer<typeof NativeUsageProvider>;
/** `/usages`: every signed-in provider with its accounts and their quota windows, at once. */
export const NativeUsages=z.object({checkedAt:z.string(),providers:z.array(NativeUsageProvider).max(50),
 /** Legacy share display mode; omitted for ranked selection (drain). */
 balancer:z.enum(['weighted','priority']).optional()}).strict();
export type NativeUsages=z.infer<typeof NativeUsages>;
/** "1d 11h", "3h 20m", "45m": how long until `resetsAt` (epoch seconds); '' when unknown, "지금" once it has passed. */
export function usageResetIn(resetsAt:number|null,now:number):string{
 if(resetsAt===null)return '';
 const minutes=Math.round((resetsAt*1000-now)/60000);
 if(minutes<=0)return '지금';
 if(minutes<60)return minutes+'m';
 const hours=Math.floor(minutes/60);
 if(hours<24)return hours+'h'+(minutes%60?' '+minutes%60+'m':'');
 return Math.floor(hours/24)+'d'+(hours%24?' '+hours%24+'h':'');
}
/** What is left of a window at `now`: a window whose reset has passed is whole again. */
export const usageRemaining=(window:NativeUsageWindow,now:number)=>window.resetsAt!==null&&window.resetsAt*1000<=now?100:Math.max(0,Math.round(100-window.usedPercent));
/**
 * `choices` (one flat list) and `providers` (the two-step form: provider, then its models) come with `/model` without a value, with
 * `effort` (the conversation model's effective reasoning effort); `usages` with `/usages` (shown as bars where the channel can).
 */
export const NativeSideAnswer=z.object({command:z.string(),text:z.string(),choices:z.array(NativeModelChoice).max(25).optional(),providers:z.array(NativeModelProvider).max(24).optional(),effort:NativeEffortView.optional(),usages:NativeUsages.optional(),/** `/new`, `/resume`: the conversation is bound to a chat channel, and this is the session the channel now uses (absent: the next message opens one). */channelBound:z.boolean().optional(),sessionId:z.uuid().optional(),/** `/neon` from a chat channel: the plan its buttons act on. Never in an HTTP answer. */neon:z.object({planId:z.uuid(),revision:z.number().int().nonnegative()}).strict().optional()}).strict();
export type NativeSideAnswer=z.infer<typeof NativeSideAnswer>;
/**
 * How heavy a child agent's task is, which picks its model family member (apps/control model-tiers.ts): light (Haiku, Luna),
 * standard (Sonnet, Sol, Terra), heavy (Opus, Carbon), frontier (Fable, Astra). `frontier` is newer (2026-12-19): an older
 * generation that meets it in stored data reads it with safeParse/catch and falls back.
 */
export const NativeTier=z.enum(['light','standard','heavy','frontier']);
export type NativeTier=z.infer<typeof NativeTier>;

export const NativeSessionCreate=z.object({title:z.string().trim().min(1).max(200).optional(),executionHost:SshAlias.optional()}).strict();
export const NativeExecutionHosts=z.object({items:z.array(z.object({alias:SshAlias,label:z.string(),online:z.boolean().nullable()}))});
export const NativeMessage=z.object({message:z.string().trim().min(1).max(32000),idempotencyKey:z.string().min(1).max(200)}).strict();
/** `steered`: the message went into the run already working (its `runId`) instead of starting a run of its own. */
/** One conversation's queue (`agent.maxQueuedPerSession`): its bounds and default, and how long a prompt merged messages may make. */
export const nativeQueueLimits={min:1,max:50,default:20,maxPromptChars:32000} as const;
/**
 * `merged`: the conversation's queue was full, so the message was appended to its newest queued (not yet started) run instead of
 * queuing a run of its own (`run.merged` event: payload `text`, `key`, `hash`, `previousHash`, optional `attachments`, `sender`,
 * `origin`, `requester`). The caller can say "앞서 대기 중인 메시지에 합쳤습니다".
 */
/** `followUp`: sent as "끝난 뒤 보내기" — it waits as a run of its own until the conversation's working run ends (never steered into it). */
/**
 * `card`: the message answered an open card (a tool confirmation card, or an ask_user question a call or the run waits for): the card
 * itself shows the answer, so a channel adds no "입력이 전달되었습니다" reply. Never sent across generations (steerForwarded drops it).
 */
export const NativeAccepted=z.object({runId:z.uuid(),state:NativeRunState,position:z.number().int().nonnegative(),steered:z.boolean().optional(),merged:z.boolean().optional(),followUp:z.boolean().optional(),card:z.boolean().optional(),automationApproval:z.object({waiting:z.boolean(),message:z.string()}).strict().optional()}).strict();
export type NativeAccepted=z.infer<typeof NativeAccepted>;
/**
 * How a message sent while the conversation's run works is delivered (`agent.queueMode`, or chosen per message):
 * `steer` (지금 끼어들기) goes into the working run, read before its next model request; `followUp` (끝난 뒤 보내기) waits as a
 * run of its own and starts once the working run ends, in the order sent. An answer to a question a call waits for always goes in.
 */
export const NativeQueueMode=z.enum(['steer','followUp']);
export type NativeQueueMode=z.infer<typeof NativeQueueMode>;
/**
 * A message's delivery chosen by its first characters, on every surface (web, CLI, Discord, Telegram, Slack): `>>` or `/later` →
 * followUp, `/now` → steer; `text` is the message without the prefix. `>>>` (a Discord block quote) is not a prefix. Null mode: none.
 */
export function parseQueuePrefix(message:string):{mode:NativeQueueMode|null;text:string}{
 const trimmed=message.replace(/^\s+/,'');
 const arrows=/^>>(?!>)[ \t]*/.exec(trimmed);
 if(arrows)return {mode:'followUp',text:trimmed.slice(arrows[0].length)};
 const word=/^\/(later|now)(?:@[A-Za-z0-9_]+)?(?:[ \t\n]+|$)/.exec(trimmed);
 if(word)return {mode:word[1]==='later'?'followUp':'steer',text:trimmed.slice(word[0].length)};
 return {mode:null,text:message};
}
/**
 * One message of a conversation's queue (GET …/sessions/:id/queue). `followUp`/`queued`: a run of its own not started yet (`runId`;
 * `followUp` when sent as "끝난 뒤 보내기", `queued` when it could not go into the working run — another role, a restart, the
 * steering bound); it may be cancelled, edited and reordered. `steered`: put into the working run (`delivered`); only shown.
 */
export const NativeQueueItem=z.object({id:z.string(),runId:z.uuid(),kind:z.enum(['followUp','queued','steered']),delivered:z.boolean(),text:z.string(),sender:z.string().nullable(),at:z.string(),position:z.number().int().nonnegative().nullable(),resumed:z.boolean()}).strict();
export type NativeQueueItem=z.infer<typeof NativeQueueItem>;
export const NativeQueue=z.object({sessionId:z.uuid(),defaultMode:NativeQueueMode,running:z.boolean(),items:z.array(NativeQueueItem)}).strict();
export type NativeQueue=z.infer<typeof NativeQueue>;
/**
 * `run.queue_changed`: a queued run was edited (payload action "edited", `text`, `hash`, `previousHash`), the queue reordered (action
 * "reordered", `order`: run ids), or messages steered into the working run entered the model's context (action "read", `keys`: the
 * request keys of their `run.steered` events): the queue no longer lists them.
 */
/** A main session's detail also carries its sub-sessions' runs and events, so the conversation shows what each child did. */
export const NativeSessionDetail=z.object({session:NativeSession,forwarded:z.array(z.object({content:z.string().max(8000),at:z.string()}).strict()).optional(),runs:z.array(NativeRun),events:z.array(NativeEvent),lastSeq:z.number().int().nonnegative(),truncated:z.boolean()}).strict();
export type NativeSessionDetail=z.infer<typeof NativeSessionDetail>;

const DiscordId=z.string().regex(/^\d{5,25}$/);
/**
 * One server channel the bot may talk in. `name` and `guildName` are filled in by Control from Discord when the channel is added.
 * `requireMention`: answer only messages that mention the bot. Without it every message of an allowed user in the channel is read,
 * which needs the Message Content intent to be switched on for the bot in Discord's developer portal.
 */
export const NativeDiscordChannel=z.object({guildId:DiscordId,channelId:DiscordId,name:z.string().max(100).nullable().default(null),guildName:z.string().max(100).nullable().default(null),requireMention:z.boolean().default(false)}).strict();
export type NativeDiscordChannel=z.infer<typeof NativeDiscordChannel>;
/** The token is write-only: it is never returned, only `tokenSet`. `allowedChannels` left out keeps the saved list. */
export const NativeDiscordUpdate=z.object({enabled:z.boolean(),token:z.string().trim().min(20).max(300).optional(),clearToken:z.boolean().optional(),allowedUserIds:z.array(DiscordId).max(20),allowedChannels:z.array(NativeDiscordChannel).max(50).optional(),
 /** Sets the bot's avatar, banner, description and status itself (default on). */
 botProfile:z.boolean().optional(),
 /** Strangers who write the bot in a DM get a pairing code a manager approves (default on). */
 pairing:z.boolean().optional(),
 /** Allowed users who may also have the agent change AgentOS settings (managers); each must be in `allowedUserIds`. Left out keeps the saved list (minus users no longer allowed). */
 managerUserIds:z.array(DiscordId).max(20).optional()}).strict();
/** The first direct message the bot sends each allowed user once it is connected: waiting, sent now, sent on an earlier save, or refused by Discord. */
export const NativeDiscordGreeting=z.object({userId:DiscordId,state:z.enum(['pending','sent','already','failed']),detail:z.string().max(300)}).strict();
export const NativeDiscordStatus=z.object({
 enabled:z.boolean(),tokenSet:z.boolean(),allowedUserIds:z.array(DiscordId),
 /** Allowed users who are also managers: their requests may change AgentOS settings through the agent. */
 managerUserIds:z.array(DiscordId).default([]),
 /** Server channels the bot answers in. Empty: a server message counts only when it mentions the bot, in any channel. Otherwise only these channels. */
 allowedChannels:z.array(NativeDiscordChannel),
 state:z.enum(['off','connecting','ready','error']),botName:z.string().nullable(),error:z.string().nullable(),
 /** Something that works only in part (for example the Message Content intent is off), without the bot being down. */
 warning:z.string().nullable(),
 greetings:z.array(NativeDiscordGreeting),
 /** Where the owner adds the bot to a server of their own: Discord only lets a bot message someone it shares a server with. */
 inviteUrl:z.string().nullable(),
 botProfile:z.boolean().optional(),
 pairing:z.boolean().optional(),
}).strict();
/** A text channel of a server the bot was invited to, as the channel picker shows it: whether the bot may post and open threads there. */
/** `forum`: a forum or media channel, where each post is a conversation and child agents get posts of their own (docs/discord-forum.md). */
export const NativeDiscordChannelOption=z.object({id:DiscordId,name:z.string().max(100),category:z.string().max(100).nullable(),canSend:z.boolean(),canThread:z.boolean(),forum:z.boolean().optional(),
 /** false: the bot cannot see this channel (a private channel or forum without the bot in its permissions); shown so the owner can fix it. */
 canView:z.boolean().optional()}).strict();
export const NativeDiscordGuildOption=z.object({id:DiscordId,name:z.string().max(100),channels:z.array(NativeDiscordChannelOption),error:z.string().max(300).nullable()}).strict();
/** Read live from Discord for the picker; nothing of it is stored. */
export const NativeDiscordChannelList=z.object({guilds:z.array(NativeDiscordGuildOption)}).strict();
export type NativeDiscordChannelOption=z.infer<typeof NativeDiscordChannelOption>;
export type NativeDiscordGuildOption=z.infer<typeof NativeDiscordGuildOption>;
export type NativeDiscordChannelList=z.infer<typeof NativeDiscordChannelList>;
export type NativeDiscordGreeting=z.infer<typeof NativeDiscordGreeting>;
export type NativeDiscordStatus=z.infer<typeof NativeDiscordStatus>;

// ---- question queue (질문함): the questions waiting for an answer, in one place ----
/** `session:<id>`: one conversation (and what its sub-agents asked); `all`: every conversation. */
export const NativeQuestionScope=z.union([z.literal('all'),z.string().regex(/^session:[0-9a-f-]{36}$/)]);
export const NativeQueuedQuestion=z.object({
 askId:z.string().min(3).max(20),sessionId:z.uuid(),
 /** Title of the conversation, the sub-agent that asked (confirmation cards of a sub-agent) and the first 8 characters of the run id. */
 sessionTitle:z.string(),subAgent:z.string().nullable(),runId:z.string().max(8),
 /** question: ask_user text/choices; card: a tool confirmation card; form: a poll or survey. */
 kind:z.enum(['question','card','form']),askedAt:z.iso.datetime(),
 question:NativeQuestion,
 /** A card the answer of which may be "항상 허용" only one at a time: the batch answers a card once or refuses. */
 batchable:z.boolean(),
}).strict();
export const NativeQuestionQueue=z.object({scope:NativeQuestionScope,questions:z.array(NativeQueuedQuestion).max(500)}).strict();
export const NativeQueueAnswer=z.object({askId:z.string().min(3).max(20),answer:z.string().trim().min(1).max(4000).optional(),values:z.array(z.string().max(1000)).max(5).optional()}).strict().refine(item=>item.answer!==undefined||item.values!==undefined,{message:'answer or values'});
export const NativeQueueAnswerBody=z.object({items:z.array(NativeQueueAnswer).min(1).max(50),singleCard:z.literal(true).optional()}).strict().refine(body=>!body.singleCard||body.items.length===1);
export const NativeQueueDismissBody=z.object({items:z.array(z.object({askId:z.string().min(3).max(20)}).strict()).min(1).max(50)}).strict();
export const NativeQueueResult=z.object({askId:z.string(),ok:z.boolean(),status:z.number().int(),code:z.string().optional(),message:z.string().optional()}).strict();
export const NativeQueueResults=z.object({results:z.array(NativeQueueResult)}).strict();
export type NativeQuestionScope=z.infer<typeof NativeQuestionScope>;
export type NativeQueuedQuestion=z.infer<typeof NativeQueuedQuestion>;
export type NativeQuestionQueue=z.infer<typeof NativeQuestionQueue>;
export type NativeQueueResult=z.infer<typeof NativeQueueResult>;
export const questionQueueDismissNote='⏹ 소유자가 질문함에서 닫았습니다';
/** Closing questions of one conversation from its cards (POST /api/native-agent/sessions/:id/questions/close): `askIds` omitted = every open one. */
export const NativeQuestionCloseBody=z.object({askIds:z.array(z.string().min(3).max(20)).min(1).max(50).optional()}).strict();
/** What a card closed by the owner in the conversation says (web, Discord, Telegram, Slack). */
export const questionCardCloseNote='⏹ 소유자가 닫음';
