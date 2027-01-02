import type {AutomationApprovalResult} from '@agent-os/contracts/automation-approval';
import type {ChannelDelivery} from './channel-delivery.ts';
import type {IncomingAttachment} from './native-attachments.ts';
import type {NativeOutsideMessage} from './native-channel-mirror.ts';
import type {NativeEvent,NativeOrigin,NativeQuestion,NativeRequester,NativeRunState,NativeSideAnswer} from '@agent-os/contracts/native-agent';

/** What an external chat channel (Discord) may do with the native agent: submit text, follow the run and await the reply. Nothing else. */
/** How a run ended. `question` is the question it ended on as plain text, for a channel that cannot show choices. */
/** `ask` is the same question with its choices, so a channel that can show buttons does (absent from older records). */
export interface NativeCompletion {state:NativeRunState;finalText:string|null;quiet?:boolean;errorCode?:string|null;errorMessage:string|null;question:string|null;ask?:NativeQuestion|null}
export interface NativeChannelGateway {
 mainWaiting?(sessionId:string):{waitReason?:string};
 readonly delivery?:ChannelDelivery|undefined;
 /** Finds or creates the session bound to (channel, externalRef) and queues the message. Same idempotencyKey returns the same run. */
 /** `steered`: the message went into the run already working in that conversation, which a channel is already following. */
 submitExternal(input:{channel:'discord';externalRef:string;title:string;message:string;idempotencyKey:string;/** Said in a voice call: a voice proves no permission, so these words never answer a card, an approval or a question. */spoken?:true;/** Pictures sent with the message; refused with a reason when they are not supported ones. */attachments?:IncomingAttachment[];/** The sender's name in that channel, shown in place of "소유자". */sender?:string;/** Where the message came from (DM or server channel) and who sent it. */origin?:NativeOrigin;/** The project whose access the sender passed: `main` its main conversation, `task` a thread that is one of its task conversations. */project?:{id:string;kind:'main'|'task'}}):Promise<{runId:string;state:NativeRunState;position:number;steered?:boolean;/** Appended to the conversation's newest queued message because its queue was full. */merged?:boolean;/** It answered an open card (a confirmation card, a question the run waits for): the card shows it, so no "입력이 전달되었습니다" reply. */card?:boolean;automationApproval?:AutomationApprovalResult}>;
 /** Settles when the run is terminal. Rejects only when `signal` aborts; a failed run resolves with its state. */
 completion(runId:string,signal?:AbortSignal):Promise<NativeCompletion>;
 /**
  * Follows one run and the child agents it starts: first every step already recorded, then each new one as it happens, in
  * sequence order and without duplicates. Resolves with the function that stops following. Optional: a channel without it
  * only posts the final reply.
  */
 watch?(runId:string,listener:(event:NativeEvent)=>void):Promise<()=>void>;
 /**
  * Every new step of a conversation and its sub-sessions as it is recorded (no replay); returns the function that stops listening.
  * Optional: a Discord project channel uses it to follow the project's runs that start outside Discord (discord-projects.ts).
  */
 subscribe?(sessionId:string,listener:(event:NativeEvent)=>void):()=>void;
 /**
  * Answers a side command (see `isSideCommand`: /help, /usage, /usages, /btw <question>, and /model, /effort, /fast without arguments) for
  * the conversation bound to (channel, externalRef), beside it: nothing is recorded, the run in progress is not touched, and the
  * caller shows the answer only to the asker. Resolves null when the message is not a side command, so it goes to submitExternal.
  * `/model` alone also carries `choices` (a channel shows them as a form), `/usages` its `usages` overview.
  */
 side?(input:{channel:'discord';externalRef:string;message:string;/** Who asked (Discord user id and name): `/resume` continues the conversation for them. */userId?:string|undefined;sender?:string|undefined;/** Telegram or Slack (absent: Discord): whose manager list `userId` is checked against. */platform?:'telegram'|'slack'|'googlechat'|undefined}):Promise<NativeSideAnswer|null>;
 /**
  * `/resume` without a value: the sessions this channel can switch to (its own first, then other recent ones), and the switch itself
  * (the channel is rebound to the chosen session like `/new` rebinds it to a fresh one). Optional: Discord only.
  */
 resumeChoices?(input:{channel:'discord';externalRef:string}):Promise<NativeResumeChoice[]>;
 switchSession?(input:{channel:'discord';externalRef:string;sessionId:string}):Promise<NativeResumeSwitch>;
 /** A button under a Neon plan (discord-neon-card.ts): runs or discards that plan for this user, checked as an owner or manager; the answer to show. */
 neonAction?(input:{channel:'discord';externalRef:string;userId:string;action:'run'|'discard';planId:string;revision:number}):Promise<string>;
 /** The turn checkpoint settings (turns per stretch, or unlimited), shown in the live status line; optional (NativeAgentService.turnLimit has this shape). */
 turnLimit?():{turns:number;unlimited:boolean};
 /** Stops a run (the `/stop` of Telegram and Slack); optional. */
 stopChannelWorkers?(ref:string,threads?:boolean):Promise<number>;
 cancel?(runId:string):Promise<unknown>;
 /**
  * A message for one sub-agent from its own chat thread (a Discord forum post of the child, discord-forum.ts): into the child's run
  * while it works (`steered`), else the child continues its sub-session with it (`resumed`; `attached` when it reports to its parent
  * run again). The parent run, while it works, is told what was asked. Optional.
  */
 childMessage?(input:{sessionId:string;message:string;idempotencyKey:string;sender?:string;origin?:NativeOrigin}):Promise<NativeChildMessage>;
 /**
  * The newest run of a child's sub-session as recorded, so a channel can show its end without having followed it
  * (discord-child-threads.ts). Null: there is none. Optional.
  */
 childStatus?(input:{sessionId:string}):Promise<NativeChildStatus|null>;
 /** The child's sub-session that started with `task` around `at` (ms), for a thread from before it was recorded; `working`: some child started by then still runs. */
 findChild?(input:{task:string;at:number}):Promise<{sessionId:string|null;working:boolean}>;
 /** Every start and end of a child run, whether or not its parent is followed; returns the function that stops listening. */
 onChildRun?(listener:(item:{sessionId:string;runId:string})=>void):()=>void;
 /** Runs that continue work an upgrade restart stopped (see NativeAgentService.resumeAfterRestart), so the channel follows them too. */
 /** Also runs resumed with "이어서 진행" or `/resume` (native-resume.ts), and notices of resumed sub-agents; `notice` is what the channel says as it follows one. */
 onResumed?(listener:(run:{runId:string;sessionId:string;channel:string|null;externalRef:string|null;notice?:string})=>void):()=>void;
 /**
  * Main runs that ended on a question (ask_user or a turn checkpoint), wherever they were started (the web, an automation, a
  * resume): the channel of the conversation shows the question with its choices once, unless it already did while following the run.
  */
 onAsked?(listener:(run:NativeAskedRun)=>void):()=>void;
 onAutomationTrial?(listener:(item:NativeAskClosed)=>void):()=>void;
 /**
  * Messages for a conversation bound to a chat that came from outside it (the web console, the CLI, an automation, an AgentOS notice
  * waking it): the chat shows `line` and follows the run (`follow`), as it does for its own messages (native-channel-mirror.ts).
  * Messages from the chat itself are not told. Optional.
  */
 onOutside?(listener:(item:NativeOutsideMessage)=>void):()=>void;
 /** A question that closed without an answer (its run ended, or nobody answered in time): its card shows `note` and takes no answer. */
 onAskClosed?(listener:(item:NativeAskClosed)=>void):()=>void;
 /**
  * A question answered anywhere (the web console, the CLI, another chat channel or this one): its cards elsewhere show who chose what
  * and lose their buttons, so the same card is not answered twice.
  */
 /** Latest terminal state, including answers journaled by a different Control generation. */
 askResolution?(askId:string):Promise<NativeAskResolution|null>;
 onAskAnswered?(listener:(item:NativeAskAnswered)=>void):()=>void;
 /**
  * Queues a message in one main conversation by its id, for `requester` (NativeAgentService.submit). Optional: a report route's
  * question card (an automation's run shown in a Discord channel, report-routes.ts) answers into the run's own conversation with it.
  */
 submit?(sessionId:string,input:{message:string;idempotencyKey:string},requester?:NativeRequester):Promise<{runId:string}>;
 /** Who a run works for (its `run.queued` requester) and the name they wrote under: a question's `requester` audience is them. */
 requesterOf?(runId:string):Promise<{requester:NativeRequester|null;sender:string|null}>;
 /** A conversation got a new title (a model's, or one a person or the agent chose: `manual`, which no automatic title replaces any more). */
 onTitled?(listener:(item:NativeTitled)=>void):()=>void;
 /** A person renamed the chat thread of a conversation: that name becomes its title (`manual`). `found` is false when no conversation is bound to it. */
 renameSession?(input:{channel:'discord';externalRef:string;title:string}):Promise<{found:boolean;changed:boolean}>;
}
/** One title change, with the chat channel its conversation belongs to (NativeChannelGateway.onTitled). */
export interface NativeTitled {sessionId:string;channel:string|null;externalRef:string|null;title:string;manual:boolean}
/** A child's newest run (NativeChannelGateway.childStatus); `finishedAt` in ms. */
export interface NativeChildStatus {runId:string;state:NativeRunState;finalText:string|null;errorMessage:string|null;title:string|null;finishedAt:number|null}
/** What became of a message for a sub-agent (NativeChannelGateway.childMessage). */
export interface NativeChildMessage {runId:string;mode:'steered'|'resumed';attached:boolean;parentRunId:string|null;text:string}
/** A main run that ended on a question, with the chat channel its conversation belongs to. */
/** `askId`: a question asked with ask_user (waiting in its call or with wait:false) while the run goes on (native-async.ts): shown at once, and its answer goes into the run. */
/** A question closed without an answer (NativeChannelGateway.onAskClosed). */
export interface NativeAskClosed {askId:string;runId:string;sessionId:string;note:string}
/** A question answered (NativeChannelGateway.onAskAnswered): `answer` is what was chosen ("한 번 허용"), `by` who chose it; `via` "chat": by a typed message, not a card (native-chat-answer.ts). */
export interface NativeAskAnswered {askId:string;runId:string;sessionId:string;answer:string;by:string;via?:'chat'}
export type NativeAskResolution={state:'answered'}&NativeAskAnswered|{state:'closed'}&NativeAskClosed;
export interface NativeAskedRun {runId:string;sessionId:string;channel:string|null;externalRef:string|null;ask:NativeQuestion;question:string|null;askId?:string;/** Where a confirmation card comes from (conversation, sub-agent, run), shown small on its card. */source?:string}

/** One entry of the `/resume` list: `here` = bound to (or detached from) this channel; `state` = how the newest run of the session ended. */
export interface NativeResumeChoice {id:string;title:string;current:boolean;here:boolean;origin:string;updatedAt:number;state:string|null}
/** The result of switching a channel to a session; `resumable`: its newest run ended failed, interrupted or cancelled. */
export interface NativeResumeSwitch {sessionId:string;title:string;state:string|null;resumable:boolean;changed:boolean;previousTitle:string|null}
