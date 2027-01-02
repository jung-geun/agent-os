import {classifyFailure,failureFacts,failureRecoveryLimits,waitForFailureRetry,type FailureFacts} from './failure-recovery.ts';
import {cloudCommand,oneCloudReminder} from './cloud-resource-reminder.ts';
import {hostProfile} from './machine-profile.ts';
import {delayRefusal,shortWait,type ForegroundPolicy} from './native-foreground.ts';
import {execLink,JobReleased,type ExecLink} from './native-job-process.ts';
import {execWatch,MonitorFeed,MonitorInput,monitorDescription,monitorEnd,type MonitorBatch,type MonitorDelivery,type MonitorTimes,type MonitorView} from './native-monitor.ts';
import {randomBytes} from 'node:crypto';
import type {AgentTool,AgentToolResult} from '@earendil-works/pi-agent-core';
import {Type} from 'typebox';
import {z} from 'zod';
import type {NativeQuestion,NativeRequester,NativeRole} from '@agent-os/contracts/native-agent';
import {studioDeliveryCardTool} from '@agent-os/contracts/studio-share';
import {permissionCardChoices} from '@agent-os/contracts/tool-permissions';

/*
 * Work that goes on while the agent does something else (NativeAgentService wires both into a run):
 *
 * - Questions (`ask_user`). By default the call waits for its answer in the run (like Claude Code's AskUserQuestion) and returns it as
 *   its result, up to agent.askWaitMinutes; children and background jobs go on meanwhile, and a /stop or a user message ends the wait.
 *   With no answer by then (or with wait:false, the default of poll and survey) the question stays open while the run goes on: its
 *   answer is put into the run between its steps like a steered message ("[AgentOS] 질문 <id>에 답이 왔습니다"), and a run that has
 *   ended gets it as its next message. `ask_wait` blocks on open questions when the agent cannot go on without.
 *   Kept in memory per conversation (AsyncQuestions); NativeAgentService.start restores the open ones from the journal after a restart.
 * - Background tool calls (`background:true` on the tools in `backgroundTools`): the call returns a job id at once and its result is
 *   put into the run between its steps when done; `jobs` lists, waits for and cancels them (BackgroundJobs, one per run). Eligible calls
 *   transfer to the conversation on normal completion; the rest stop with the run. `exec` with `monitor` is such a job that also
 *   delivers its new output lines as they arrive (native-monitor.ts). Each job is recorded (JobRecorder,
 *   native-durable-jobs.ts): a restart or update leaves it for the next Control instead of stopping it.
 * - A user message while the run works (Attention, human in the loop like Codex, Claude Code and pi): Pi reads a steered message only
 *   at the next turn boundary, after every tool call of the turn has returned. So calls that only wait (jobs wait, ask_wait,
 *   wait_agent) return at once, and a foreground command still running `handoffGraceMs` after the message (the tools in
 *   `handoffTools`) becomes a background job of the run: it keeps running and collecting its output, its result arrives later like
 *   any job's, and the call returns now saying so. Quick calls and file edits finish as they are; stopping is still /stop (cancel).
 */

export const asyncLimits={
 /** Questions of one conversation waiting for an answer at the same time. */openQuestions:5,
 /** Confirmation cards of one conversation open at the same time. */openCards:20,
 /** How long a call waits for its card before the run goes on without it (the card stays open). */cardWaitMs:3*60_000,
 /** Background jobs one run may have running at once, and start in all. */runningJobs:hostProfile.backgroundJobs,jobsPerRun:40,
 /** Default and longest wait of ask_wait / jobs wait. */waitMs:120_000,maxWaitMs:600_000,
 /** An open question older than this no longer catches answers. */questionTtlMs:7*24*3600_000,
 /** A foreground command still running this long after a user message arrived moves to a background job (a quick one just finishes). */handoffGraceMs:800,
} as const;

/** Foreground tools whose long call moves to a background job when a user message arrives (they keep running there). */
export const handoffTools:ReadonlySet<string>=new Set(['exec']);

/**
 * A run's "a user message arrived" signal. NativeAgentService fires it when a message is steered into the working run and marks it
 * read when the next user message enters the model's context; `pending` is true in between, so a wait that starts after the message
 * arrived (in the same turn) returns at once too.
 */
export class Attention {
 readonly #listeners=new Set<()=>void>();
 /** Messages so far, and those not yet in the model's context. */
 count=0;
 #unread=0;
 get pending(){return this.#unread>0;}
 on(listener:()=>void):()=>void{this.#listeners.add(listener);return ()=>{this.#listeners.delete(listener);};}
 fire(){this.count++;this.#unread++;for(const listener of [...this.#listeners])listener();}
 read(){this.#unread=0;}
 /** Resolves when a message arrives (at once when one is pending); `off` stops listening. */
 next():{arrived:Promise<void>;off:()=>void}{
  let off:()=>void=()=>undefined;
  const arrived=this.pending?Promise.resolve():new Promise<void>(resolve=>{off=this.on(()=>{off();resolve();});});
  return {arrived,off:()=>off()};
 }
}
/** Appended to the result of a wait that a user message ended. */
export const interruptedNote='[AgentOS] 사용자 메시지가 도착해 기다림을 멈췄습니다. 그 메시지를 먼저 읽고 반영하세요(다음 단계에 들어옵니다). 필요하면 그 뒤 다시 기다리세요.';
/** The result of a foreground call that moved to a background job. */
export function handedOffText(job:Pick<BackgroundJob,'id'|'label'|'startedAt'>):string{
 return '[AgentOS] 사용자 메시지가 도착해 이 명령을 백그라운드 job '+job.id+'로 넘겼습니다('+job.label+', '+seconds(Date.now()-job.startedAt)+' 실행됨). 명령은 계속 실행되며 출력도 계속 모읍니다; 끝나면 상태를 알려 드리며, jobs action "wait" id "'+job.id+'"로 기다리거나 "cancel"로 멈출 수 있습니다. 먼저 사용자 메시지를 읽고 반영하세요.';
}

/**
 * Tools that take `background:true`. The rule: a call that may take seconds or more (network, a process, a page) and that only reads
 * or is self-contained, so the next steps need not wait for it. Left out: file edits (their order matters and they are quick), the
 * agent's own state (todo_write, ask_user, spawn_agent, which is already in the background), settings, upgrades, worktrees and MCP
 * tools (unknown side effects).
 */
export const backgroundTools:ReadonlySet<string>=new Set(['wait_agent','exec','dev_sync','web_search','web_fetch','browser','session_search','memory_search','read_pdf','read_document']);

/**
 * Takes one steered message out of an agent's queue if the model has not read it yet; the others keep their order. Synchronous, so no
 * step of the agent runs in between. Needs steeringMode 'all': only then does the peek show the whole steering queue.
 */
export function retractSteered<M>(agent:{peekQueuedMessages():readonly M[];clearSteeringQueue():void;steer(message:M):void},message:M):boolean{
 const queued=[...agent.peekQueuedMessages()];
 if(!queued.includes(message))return false;
 agent.clearSteeringQueue();
 for(const item of queued)if(item!==message)agent.steer(item);
 return true;
}

const shortId=(prefix:string)=>prefix+randomBytes(3).toString('hex');
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();
const textOf=(result:Pick<AgentToolResult<unknown>,'content'>|undefined)=>(result?.content??[]).flatMap(block=>block.type==='text'?[block.text]:block.type==='image'?['[image]']:[]).join('\n');
const seconds=(ms:number)=>ms<1000?ms+'ms':(ms/1000).toFixed(ms<10_000?1:0)+'초';

// ---- questions ----

export interface AsyncAsk {
 id:string;runId:string;sessionId:string;toolCallId:string;question:NativeQuestion;
 /** Who the run that asked works for: a `requester`/`private` question takes answers from them (and the console owner) only. */
 requester:NativeRequester|null;askedAt:number;state:'waiting'|'answered'|'closed';answer?:string;
 /** Closed without an answer (its run ended, or nobody answered in time): why, as its cards now say. */closedNote?:string;
 /** ask_wait calls waiting for this one right now. */waiters:Set<(ask:AsyncAsk)=>void>;
 /**
  * A confirmation card: the run whose call waits for it (a sub-agent's card is asked for its conversation's run, `runId`). The card
  * closes when this run ends, whoever's card it is, and an answer goes to that call or nowhere (never queued as a message).
  */
 askerRunId?:string;
 /** Where the card is journaled (`run.question`), when that is not `runId` in `sessionId` (a project worker whose run ended, step O2). */
 home?:{id:string;sessionId:string;parentId:string|null;role:NativeRole};
 /** One line saying where the card comes from (conversation, sub-agent and run), shown on its cards. */source?:string;
 /** Who answered, as the cards say ("소유자", a chat name), and the request key of that answer (a repeated request is the same answer). */
 answeredBy?:string;answerKey?:string;
 /** Answered by a plain chat message instead of its card (native-chat-answer.ts). */via?:'chat';
 /** Closed by the owner without an answer (a card's 닫기, the question queue): declined or ignored, see ownerClosedResult. */dismissed?:boolean;
 /**
  * A chat message judged to answer several questions at once (native-chat-answer.ts match): what became of each, said once – by the
  * call that takes this question's answer, so nothing more goes into the run.
  */
 chatNote?:string;
 /** Answered only in part by a chat message: what it said and what is still missing (the agent asks again for that part only). */
 partial?:{got:string;missing:string};
 /** Answered on its card only, never by a chat message (an MCP server's elicitation: its answer goes to that server). */formOnly?:boolean;
 /** Only a directly authenticated owner may answer this server-owned card. */ownerOnly?:boolean;
 /**
  * A confirmation card whose call was put on hold: a user message came while it waited, so the call ended unrun and the run read the
  * message first (NativeAgentService.confirmTaint). The card stays open; an answer that no call takes is told to the run instead.
  */
 held?:boolean;
 /** The run and conversation whose call was put on hold: the card outlives the run, and its approval is for that conversation only. */
 heldBy?:{runId:string;sessionId:string;child:boolean};
}
/** The result of a call put on hold while its confirmation card waited (the card stays open; see AsyncAsk.held). */
export const heldCallNote='[AgentOS] This call was not run yet: a user message arrived while it waited for its confirmation card, so read that message first (it comes in your next step). The card stays open for the user. If the call is still needed after the message, call it again with the same input: it then waits for that same card, or runs at once if the user approved it meanwhile. If the message changes the plan, leave it.';
/** The result of a call whose card nobody answered yet: the card never expires, the run goes on with other work meanwhile. */
export const unansweredCallNote='[AgentOS] This call was not run yet: nobody has answered its confirmation card. That is not a refusal – the card stays open with no time limit. Do not do it another way or hand it to another agent. Go on with work that does not need this approval; you are told when the answer comes, and the same call with the same input then runs without asking again. When nothing else is left, end your answer with a short list of the approvals still waiting and what each is for.';
/** The result of a call that needed a card while a user message was already waiting unread: no card was shown. */
export const heldBeforeCardNote='[AgentOS] This call was not run: a user message arrived before it could be confirmed, so read that message first (it comes in your next step). No confirmation card was shown. If the call is still needed after the message, call it again: the confirmation card is shown then.';

/** Whether a question is a tool confirmation card (native-safety.ts confirmQuestion): only its waiting call may take an answer. */
export function isConfirmCard(question:Pick<NativeQuestion,'question'|'options'|'call'>):boolean{
 return !!question.call||permissionCardChoices(question as NativeQuestion)!==null||confirmCardLine.test(question.question);
}
/** The question line a confirmation card starts with (native-safety.ts confirmQuestion). */
export const confirmCardLine=/^\[안전 확인 [0-9a-f]{6}\]/;

/** The question an answer message names: the line "질문: …" that the cards, typed answers and poll/survey results start with. */
export function answeredQuestion(message:string):string|null{
 const line=/^(?:\[(?:투표|설문) 결과\] )?질문: (.+)$/m.exec(message.slice(0,2000))?.[1];
 return line?line.replace(/^(?:📊|📝)\s*/u,'').trim():null;
}
/**
 * Whether an answer message names `question`: its "질문: …" line is the question. A question of several lines is on that line with its
 * first line and in full after it (the cards write the whole question, then "답변: …"): the first line and the whole text must match.
 * Before, only the first line was compared with the whole question, so an answer to a question of several lines answered nothing.
 */
export function namesQuestion(question:string,message:string):boolean{
 const named=answeredQuestion(message);
 if(named===null)return false;
 const text=question.trim();
 if(text===named||oneLine(text)===oneLine(named))return true;
 if(!text.includes('\n'))return false;
 const first=text.split('\n')[0]!.replace(/^(?:📊|📝)\s*/u,'').trim();
 return oneLine(first)===oneLine(named)&&oneLine(message.slice(0,20000)).includes(oneLine(text));
}

/**
 * Whether `by` may answer `ask` (the rule of the channel cards, discord-forms.ts): the console owner always; anyone when the question
 * is for everyone or when the run was not started by a chat user (web, automation); otherwise only the chat user the run works for.
 */
export function mayAnswer(ask:Pick<AsyncAsk,'question'|'requester'|'ownerOnly'>,by:NativeRequester|null):boolean{
 // The audience default of native-ask.ts formAudience (not imported: native-ask.ts reads asyncLimits from here).
 if(ask.question.call?.tool===studioDeliveryCardTool)return by?.kind==='owner';
 const audience=ask.question.audience??(ask.question.kind==='poll'||ask.question.kind==='survey'?'everyone':'requester');
 if(by?.kind==='owner')return true;
 if(ask.ownerOnly)return false;
 // An MCP client the owner did not mark trusted never approves a confirmation card, whoever's run it is (docs/mcp-server.md).
 if(by?.kind==='mcp'&&by.trust!=='trusted'&&isConfirmCard(ask.question))return false;
 if(audience==='everyone')return true;
 const owner=ask.requester?.kind==='orchestrator'?ask.requester.on:ask.requester;
 if(!owner||owner.kind==='owner'||owner.kind==='automation')return true;
 // An MCP client's task: the client itself, or a manager on a chat channel (the owner answered above).
 if(owner.kind==='mcp')return by?.kind==='mcp'?by.clientId===owner.clientId:!!by&&(by.kind==='discord'||by.kind==='telegram'||by.kind==='slack'||by.kind==='googlechat')&&by.manager&&by.guest!==true;
 return !!by&&by.kind===owner.kind&&'userId' in by&&by.userId===owner.userId;
}

/** Open questions per conversation (main session), in memory. */
export class AsyncQuestions {
 readonly #bySession=new Map<string,AsyncAsk[]>();
 readonly #unpublished=new WeakSet<AsyncAsk>();
 /** Questions still waiting for an answer in a conversation, oldest first. */
 open(sessionId:string):AsyncAsk[]{return this.#waiting(sessionId).filter(ask=>!this.#unpublished.has(ask));}
 #waiting(sessionId:string):AsyncAsk[]{
  // Answered questions are kept a while, so ask_wait can still return their answer; expired ones are dropped.
  const now=Date.now(),kept=(this.#bySession.get(sessionId)??[]).filter(ask=>ask.state==='waiting'||now-ask.askedAt<24*3600_000).slice(-50);
  if(kept.length)this.#bySession.set(sessionId,kept);else this.#bySession.delete(sessionId);
  return kept.filter(ask=>ask.state==='waiting');
 }
 get(sessionId:string,id:string){return (this.#bySession.get(sessionId)??[]).find(ask=>ask.id===id&&!this.#unpublished.has(ask));}
 /** Every question still waiting, in all conversations, oldest first (the question queue). */
 allOpen():AsyncAsk[]{return [...this.#bySession.keys()].flatMap(sessionId=>this.open(sessionId)).sort((a,b)=>a.askedAt-b.askedAt);}
 /** A question of any conversation by id, in any state. */
 find(id:string):AsyncAsk|undefined{for(const list of this.#bySession.values()){const ask=list.find(item=>item.id===id&&!this.#unpublished.has(item));if(ask)return ask;}return undefined;}
 /** Questions waiting for an answer in this process, every conversation (agentos_status); confirmation cards counted apart. */
 counts():{questions:number;confirmCards:number}{
  let questions=0,confirmCards=0;
  for(const sessionId of [...this.#bySession.keys()])for(const ask of this.open(sessionId)){if(isConfirmCard(ask.question))confirmCards++;else questions++;}
  return {questions,confirmCards};
 }
 /** A new open question; the same question text already waiting is returned instead (one card, one match). Null when the limit is reached. */
 add(input:Omit<AsyncAsk,'id'|'askedAt'|'state'|'waiters'>,deferPublication=false):{ask:AsyncAsk;created:boolean}|null{
  const open=this.#waiting(input.sessionId),same=open.find(ask=>{
   if(ask.question.call?.tool===studioDeliveryCardTool||input.question.call?.tool===studioDeliveryCardTool){
    if(ask.question.call?.tool!==input.question.call?.tool||ask.runId!==input.runId||ask.toolCallId!==input.toolCallId)return false;
   }
   return ask.question.question.trim()===input.question.question.trim();
  });
  if(same)return this.#unpublished.has(same)?null:{ask:same,created:false};
  // Cards do not expire, so they are counted apart from questions.
  const card=isConfirmCard(input.question);
  if(open.filter(ask=>isConfirmCard(ask.question)===card).length>=(card?asyncLimits.openCards:asyncLimits.openQuestions))return null;
  const ask:AsyncAsk={...input,id:shortId('q-'),askedAt:Date.now(),state:'waiting',waiters:new Set()};
  if(deferPublication)this.#unpublished.add(ask);
  this.#bySession.set(input.sessionId,[...this.#bySession.get(input.sessionId)??[],ask]);
  return {ask,created:true};
 }
 /** Reveal a reserved card once its journal entry and provenance are committed. */
 publish(ask:AsyncAsk){this.#unpublished.delete(ask);}
 discardUnpublished(ask:AsyncAsk){
  if(!this.#unpublished.delete(ask))return;
  const kept=(this.#bySession.get(ask.sessionId)??[]).filter(item=>item!==ask);
  if(kept.length)this.#bySession.set(ask.sessionId,kept);else this.#bySession.delete(ask.sessionId);
 }
 /** The open question an answer message is for, if any. */
 match(sessionId:string,message:string):AsyncAsk|undefined{
  const named=answeredQuestion(message);
  if(!named)return undefined;
  // Newest first: a question asked again later is the one being answered.
  return [...this.open(sessionId)].reverse().find(ask=>namesQuestion(ask.question.question,message));
 }
 /** A question closed without an answer that `message` answers (a late click on its card): refused, never taken as a new request. */
 matchClosed(sessionId:string,message:string):AsyncAsk|undefined{
  const named=answeredQuestion(message);
  if(!named)return undefined;
  this.open(sessionId);
  return [...this.#bySession.get(sessionId)??[]].reverse().find(ask=>!this.#unpublished.has(ask)&&ask.state==='closed'&&namesQuestion(ask.question.question,message));
 }
 /** Closes a question nobody answered (its run ended, or the time is up): waiters wake, later answers are refused (matchClosed). */
 close(ask:AsyncAsk,note:string):boolean{
  if(ask.state!=='waiting')return false;
  ask.state='closed';ask.closedNote=note;
  const waiters=[...ask.waiters];ask.waiters.clear();
  for(const wake of waiters)wake(ask);
  return true;
 }
 /** Questions of a run still waiting (to close them when it ends). */
 waitingOf(runId:string):AsyncAsk[]{return [...this.#bySession.values()].flat().filter(ask=>ask.runId===runId&&ask.state==='waiting');}
 /** Confirmation cards still waiting whose call belongs to `runId` (it asked them, for itself or for its conversation's run). */
 waitingAsker(runId:string):AsyncAsk[]{return [...this.#bySession.values()].flat().filter(ask=>ask.askerRunId===runId&&ask.state==='waiting');}
 /** The newest question `message` answers in any state (waiting, answered or closed), in one of `sessionIds`. */
 matchAny(sessionIds:readonly string[],message:string):AsyncAsk|undefined{
  const named=answeredQuestion(message);
  if(!named)return undefined;
  for(const id of sessionIds)this.open(id);
  const all=sessionIds.flatMap(id=>this.#bySession.get(id)??[]).sort((a,b)=>a.askedAt-b.askedAt);
  return all.reverse().find(ask=>!this.#unpublished.has(ask)&&namesQuestion(ask.question.question,message));
 }
 /** Records the answer and wakes ask_wait calls waiting for it; true when one took it (then nothing more is put into the run). */
 answer(ask:AsyncAsk,text:string,via?:'chat'):boolean{
  ask.state='answered';ask.answer=text;if(via)ask.via=via;
  const waiters=[...ask.waiters];ask.waiters.clear();
  for(const wake of waiters)wake(ask);
  return waiters.length>0;
 }
 /** Waits until one of `asks` is answered, the time is up, `signal` aborts or a user message arrives (`attention`); resolves with the answered ones. */
 async wait(asks:readonly AsyncAsk[],timeoutMs:number,signal?:AbortSignal,attention?:Attention):Promise<AsyncAsk[]>{
  const answered=()=>asks.filter(ask=>ask.state==='answered');
  // Nothing left to wait for (each answered or closed already): at once.
  if(answered().length||!asks.some(ask=>ask.state==='waiting')||attention?.pending)return answered();
  await new Promise<void>(resolve=>{
   let timer:NodeJS.Timeout|undefined,unlisten=()=>{};
   const done=()=>{clearTimeout(timer);unlisten();for(const ask of asks)ask.waiters.delete(wake);signal?.removeEventListener('abort',done);resolve();};
   const wake=()=>done();
   for(const ask of asks)ask.waiters.add(wake);
   timer=setTimeout(done,timeoutMs);timer.unref?.();
   if(signal?.aborted)return done();
   signal?.addEventListener('abort',done,{once:true});
   if(attention)unlisten=attention.on(done);
  });
  return answered();
 }
 /** Puts back a question recorded before a restart (NativeAgentService.restoreQuestions), with its id and time; open or closed. */
 restore(input:Omit<AsyncAsk,'waiters'>):AsyncAsk{
  const ask:AsyncAsk={...input,waiters:new Set()},list=(this.#bySession.get(input.sessionId)??[]).filter(item=>item.id!==input.id);
  this.#bySession.set(input.sessionId,[...list,ask].sort((a,b)=>a.askedAt-b.askedAt));
  return ask;
 }
 /** A run ended: its ask_wait calls stop waiting (the questions stay open for the next message). */
 release(runId:string){for(const list of this.#bySession.values())for(const ask of list)if(ask.runId===runId&&(!ask.askerRunId||ask.askerRunId===runId))ask.waiters.clear();}
}

/** What the agent reads when an answer arrives while it works (or with the message that starts the next run). */
export function answerNote(ask:AsyncAsk,message:string,current:boolean):string{
 return '[AgentOS] 질문 '+ask.id+'에 답이 왔습니다'+(current?'':' (이전 실행에서 보낸 질문: "'+clip(oneLine(ask.question.question),200)+'")')+':\n'+message;
}
/** What the owner closing a question without an answer means (the result of a call waiting for it, and the notes below). */
const ownerClosedAdvice='Take it as declined or to be ignored: do not ask the same again. If you really cannot go on without it, find another way or explain why you need it.';
/** The result of an ask_user / ask_wait call whose question the owner closed without an answer. */
export function ownerClosedResult(ask:AsyncAsk):string{
 return 'Question '+ask.id+' ("'+clip(oneLine(ask.question.question),120)+'") was closed by the owner without an answer ('+(ask.closedNote??'closed')+'). '+ownerClosedAdvice;
}
/** What a run reads (once) when the owner closed questions no call waited for; for the next run when the run that asked ended. */
export function ownerClosedNote(asks:readonly AsyncAsk[],current:boolean):string{
 const list=asks.map(ask=>ask.id+'("'+clip(oneLine(ask.question.question),120)+'")').join(', ');
 return '[AgentOS] 소유자가 질문 '+list+(current?'':'(이전 실행에서 보낸 질문)')+'을 답 없이 닫았습니다. 거절 또는 무시로 보고 같은 것을 다시 묻지 마세요. 꼭 필요하면 다른 방법을 찾거나 왜 필요한지 설명하세요.';
}
export function refusedNote(ask:AsyncAsk):string{
 return '\n\n[AgentOS] 위 메시지는 질문 '+ask.id+'의 답 형식이지만, 보낸 사람은 이 질문에 답할 수 있는 사람(요청자)이 아니어서 답으로 받지 않았습니다. 질문은 계속 답을 기다립니다.';
}
/** The line a final answer ends with while questions of the run still wait. */
export function waitingLine(asks:readonly AsyncAsk[]):string{
 const name=(ask:AsyncAsk)=>(ask.question.call?'승인 · '+ask.question.call.tool+': ':'질문 · ')+clip(oneLine(ask.question.question.replace(confirmCardLine,'')),120);
 return '⏳ 답을 기다리는 질문 '+asks.length+'개 — 웹 질문함이나 위 카드에서 답하세요 (시간 제한 없음)\n'+asks.slice(0,8).map(ask=>'- '+name(ask)).join('\n')+(asks.length>8?'\n- 그 밖에 '+(asks.length-8)+'개':'');
}

export const askWaitDescription='Wait for answers to your ask_user questions (id or ids; default every open one); withdraw:true closes those no longer needed. Returns at the first answer, when the user sends a message, or after timeoutMs (default '+asyncLimits.waitMs+') with "no answer yet". Answers arrive by themselves; keep working unless the answer is required for your next step.';
export const AskWaitInput=z.object({id:z.string().min(3).max(20).optional(),ids:z.array(z.string().min(3).max(20)).min(1).max(asyncLimits.openQuestions).optional(),timeoutMs:z.number().int().min(1000).max(asyncLimits.maxWaitMs).optional(),withdraw:z.boolean().optional()}).strict();

// ---- background jobs ----

export type JobState='running'|'succeeded'|'failed'|'cancelled';
export interface BackgroundJob {
 failure?:import('@agent-os/contracts/automation').AutomationFailureKind;
 diagnosis?:string;
 detached?:boolean;waits?:number;id:string;tool:string;toolCallId:string;label:string;state:JobState;startedAt:number;finishedAt?:number;
 /** The whole result text, once finished. */text?:string;
 /** Whether the result was read by jobs wait (or the job was cancelled). */delivered:boolean;
 /** A foreground call that moved here when a user message arrived (handoffTools), not one started with background:true. */handedOff?:boolean;
 controller:AbortController;done:Promise<void>;
 /** A monitor (exec with `monitor`): what it saw and delivered so far, and the words of its end. */monitor?:MonitorView;note?:string;
 /** The command it runs, for hooks and screens. */command?:string;
 /** Its record (native-durable-jobs.ts). */record?:string;
 /** Left for the next Control (a restart): still running as far as its record says. */released?:boolean;
 /** Taken over after a restart; ended because of one; how often it ran again. */recovered?:boolean;interrupted?:boolean;reruns?:number;
}
/** Records the jobs of one run so they survive Control (DurableJobs.recorder). */
export interface JobRecorder {
 /** For a process exec starts: `keep` when it is a job from the start. */
 link(keep:boolean):ExecLink;
 /** Before the work starts (a handed-off command: as it becomes a job). */
 open(job:BackgroundJob,args:Record<string,unknown>,link?:ExecLink):Promise<void>;
 /** Fences an automatic failure retry in the existing leased record. */
 retry?(job:BackgroundJob,attempt:number,facts:FailureFacts):Promise<false|true|((signal:AbortSignal)=>Promise<AgentToolResult<unknown>>)>;
 ended(job:BackgroundJob,facts?:FailureFacts):void;
 /** Its result went into the conversation. */
 read(job:BackgroundJob):void;
 /** The run is being stopped for a restart: jobs are left running, or for the next Control to run or report. */
 releasing():boolean;
 /** Control was told to stop: a job that fails now is left for the next one (its command may have had the same signal). */
 exiting():boolean;
 release(job:BackgroundJob):void;
}
export interface JobsHost {
 runningLimit?():number;
 /** Puts a finished job's result into the run between its steps; false when the run takes no more (it is ending). */
 peers?():BackgroundJob[];
 readPeer?(job:BackgroundJob):void;
 cancelPeer?(job:BackgroundJob):boolean;
 /** A cancel response must not race Control stopping before the durable write. */
 flushCancellation?():Promise<void>;
 deliver(job:BackgroundJob,text:string):boolean;
 /** Takes back the notice of `deliver` when the model has not read it yet: `jobs wait` returned the result itself. */
 retract?(job:BackgroundJob):void;
 /** Journals the job's state (`run.job`). */
 changed(job:BackgroundJob):void;
 record?:JobRecorder|undefined;
 /** The run's own signal: everything stops with the run. */
 signal:AbortSignal;
 /** User messages arriving while the run works: `jobs wait` returns, a long foreground call of `handoffTools` becomes a job. */
 attention?:Attention;
 foreground?:ForegroundPolicy;
 /** Gives a monitor's new lines to the conversation; absent: this run offers no monitors (a remote sandbox shows no output while a command runs). */
 monitor?:{deliver(job:BackgroundJob,batch:MonitorBatch):Promise<MonitorDelivery>;/** Secrets out of what is delivered and shown; `source`: the command itself. */mask(text:string,source:string):string;onError(error:unknown):void;times?:MonitorTimes|undefined};
}
const JobsInput=z.object({action:z.enum(['list','wait','cancel']),id:z.string().min(3).max(20).optional(),ids:z.array(z.string().min(3).max(20)).min(1).max(asyncLimits.jobsPerRun).optional(),timeoutMs:z.number().int().min(1000).max(asyncLimits.maxWaitMs).optional(),any:z.boolean().optional()}).strict();
export const jobsDescription='Background jobs (calls made with background:true): action list; wait (id or ids, any:true for the first, timeoutMs, default '+asyncLimits.waitMs+'; a user message ends it) returns finished results; cancel. Results also arrive by themselves between steps; keep working instead of waiting.';

/** What a restart did to a job, after its line in lists. */
export function jobMarks(job:Pick<BackgroundJob,'recovered'|'reruns'>):string{
 return (job.recovered?' [recovered after restart]':'')+(job.reruns?' [re-run '+job.reruns+']':'');
}

/** What a job is about, for lists and the injected result: the tool and its query, url, command or action. */
export function jobLabel(tool:string,args:unknown):string{
 const record=typeof args==='object'&&args!==null?args as Record<string,unknown>:{};
 if(tool==='exec'&&record.monitor)tool='monitor';
 const about=['query','url','command','action','path'].map(key=>record[key]).find((value):value is string=>typeof value==='string'&&value.trim().length>0);
 return tool+(about?' '+JSON.stringify(clip(oneLine(about),120)):'');
}

/** One run's background jobs. */
export class BackgroundJobs {
 readonly #cloudReminder=oneCloudReminder();
 readonly #jobs=new Map<string,BackgroundJob>();
 /** Jobs a `jobs wait` call waits for right now: their result is returned there instead of being put into the run. */
 readonly #waiting=new Set<string>();
 /** Ends a `jobs wait` on a monitor when new lines of it came. */
 readonly #arrived=new Map<string,()=>void>();
 // Reserve capacity before an interactive call starts; it must never be stranded in the foreground.
 #reserved=0;
 #closed=false;
 constructor(readonly host:JobsHost){}
 list():BackgroundJob[]{return [...this.#jobs.values()];}
 running():BackgroundJob[]{return this.list().filter(job=>job.state==='running'&&!job.released);}
 /** The tool as the run gets it: with `background` in its parameters, and that call starting a job instead. */
 wrap(tool:AgentTool,isAgyWait?:(id:string)=>boolean):AgentTool{
  if(tool.name==='exec'){
   const original=tool;tool={...original,execute:async(id,args,signal,update)=>{
    const result=await original.execute(id,args,signal,update),note=this.#cloudReminder(cloudCommand((args as {command?:unknown}|null)?.command));
    return note?{...result,content:[...result.content,{type:'text',text:note}]}:result;
   }};
  }
  const schema=(tool.parameters??{}) as Record<string,unknown>,properties=(schema.properties??{}) as Record<string,unknown>;
  const watched=tool.name==='exec'&&!!this.host.monitor;
  const {$schema:_dialect,...monitor}=z.toJSONSchema(MonitorInput,{io:'input'}) as Record<string,unknown>;
  const parameters={...schema,type:'object',properties:{...properties,background:{type:'boolean',description:'Returns a job id now, the result later (see jobs).'},...watched?{monitor:{...monitor,description:monitorDescription}}:{}}};
  return {...tool,parameters:Type.Unsafe<Record<string,unknown>>(parameters),
   execute:async(toolCallId,args,signal,onUpdate)=>{
    const {background,...rest}=(args??{}) as Record<string,unknown>;
    if(watched&&rest.monitor!=null){
     signal?.throwIfAborted();
     const input=MonitorInput.parse(rest.monitor),job=this.start(tool,toolCallId,{...rest,monitor:input});
     return {content:[{type:'text',text:'Started monitor '+job.id+' ('+job.label+') for at most '+(input.minutes??5)+' min. New stdout lines come to you by themselves, batched, between your steps or as a new turn; its end is announced once. jobs action "cancel" with id "'+job.id+'" stops it. If AgentOS restarts, the monitor stops and you are told.'}],details:{job:job.id}};
    }
    // The reply-local agy wait uses its CLI deadline, never a generic short wait or a detached wait job.
    if(tool.name==='wait_agent'&&isAgyWait?.(toolCallId))return tool.execute(toolCallId,rest as never,signal,onUpdate);
    if(background!==true){
     const policy=this.host.foreground;
     const refusal=delayRefusal(policy,tool.name,rest);
     if(refusal)return {content:[{type:'text',text:refusal}],details:null};
     if(policy?.budgetMs&&tool.name==='wait_agent')rest.timeoutMs=shortWait(typeof rest.timeoutMs==='number'?rest.timeoutMs:60000,policy);
     // Browser batches can contain waits; even a snapshot may be queued behind a waiting tab.
     return (handoffTools.has(tool.name)||policy&&tool.name==='browser')&&this.host.attention?this.#foreground(tool,toolCallId,rest,signal,onUpdate):tool.execute(toolCallId,rest as never,signal,onUpdate);
    }
    signal?.throwIfAborted();
    const job=this.start(tool,toolCallId,rest);
    return {content:[{type:'text',text:'Started background job '+job.id+' ('+job.label+'). Completion is announced between your steps; use jobs wait to read the result; meanwhile continue with work that does not need it. jobs action "wait" with id "'+job.id+'" waits for it, "cancel" stops it.'}],details:{job:job.id}};
   }};
 }
 /** Why no job can start now, or null. */
 #refusal():string|null{
  if(this.#closed)return 'This run is ending; no background job can start now.';
  const limit=this.host.runningLimit?.()??asyncLimits.runningJobs;
  if(this.#reserved+this.running().length>=limit)return 'Too many background jobs are running ('+limit+'). Wait for one with jobs action "wait" (any:true) or cancel one first.';
  if(this.#reserved+this.#jobs.size>=asyncLimits.jobsPerRun)return 'This run already started '+asyncLimits.jobsPerRun+' background jobs; finish this run before starting more.';
  return null;
 }
 start(tool:AgentTool,toolCallId:string,args:Record<string,unknown>):BackgroundJob{
  const refused=this.#refusal();
  if(refused)throw new Error(refused);
  const controller=new AbortController(),signal=AbortSignal.any([controller.signal,this.host.signal]);
  const job=this.#open(tool.name,toolCallId,args,controller,Date.now());
  const record=this.host.record,link=tool.name==='exec'?record?.link(true):undefined;
  // A job released already (DetachedJobs.release) stays released, whatever the run it came from says by now.
  if(link)link.releasing=()=>!!job.released||!!record?.releasing()&&job.state==='running';
  if(link)link.admission=reason=>{if((job.note??'')!==reason){job.note=reason;this.host.changed(job);}};
  const {monitor:watch,...call}=args;
  if(typeof args.command==='string')job.command=args.command;
  const feed=watch&&this.host.monitor?this.#feed(job,watch as MonitorInput):undefined;
  const run=()=>tool.execute(toolCallId+':'+job.id,(feed?{...call,[execWatch]:feed}:call) as never,signal);
  if(feed){
   signal.addEventListener('abort',()=>feed.close(),{once:true});
   this.host.changed(job);
  }
  this.#follow(job,record?async()=>{
   // Recorded before the work starts.
   await record.open(job,args,link);
   signal.throwIfAborted();
   return link?execLink.run(link,run):execLink.exit(run);
  }:()=>execLink.exit(run),signal,feed,!!record?.retry&&!feed);
  return job;
 }
 #feed(job:BackgroundJob,input:MonitorInput):MonitorFeed{
  const host=this.host.monitor!,mask=(text:string)=>host.mask(text,job.command??'');
  const feed=new MonitorFeed(input,{
   deliver:batch=>job.state==='running'&&!job.released?host.deliver(job,batch).then(how=>{const wake=this.#arrived.get(job.id);if(how==='steered')wake?.();return how;}):Promise.resolve('lost'),
   mask,changed:view=>{job.monitor=view;if(job.state==='running'&&!job.released)this.host.changed(job);},
   stop:why=>{if(job.state!=='running')return;job.note=why;this.expire(job,why);this.host.deliver(job,this.#completionNotice(job)+'\n'+why);},onError:host.onError,
  },host.times);
  job.monitor=feed.view;
  return feed;
 }
 #open(tool:string,toolCallId:string,args:Record<string,unknown>,controller:AbortController,startedAt:number,handedOff=false):BackgroundJob{
  const job:BackgroundJob={id:shortId('j-'),tool,toolCallId,label:jobLabel(tool,args),state:'running',startedAt,delivered:false,...handedOff?{handedOff:true}:{},controller,done:Promise.resolve()};
  this.#jobs.set(job.id,job);
  this.host.changed(job);
  return job;
 }
 /** Waits for a job's call and records how it ended: its result goes into the run unless a `jobs wait` call takes it. */
 #follow(job:BackgroundJob,call:()=>Promise<AgentToolResult<unknown>>,signal:AbortSignal,feed?:MonitorFeed,mayRetry=false){
  job.done=(async()=>{
   let text='',failed=false,facts:FailureFacts|undefined,replay:((signal:AbortSignal)=>Promise<AgentToolResult<unknown>>)|undefined;
   for(let attempt=0;;attempt++){
    try{
     const result=await (replay?execLink.exit(()=>replay!(signal)):call());
     text=textOf(result)||'(빈 결과)';failed=result.isError===true;
     const details=result.details as {timedOut?:unknown;exitCode?:unknown;errorCode?:unknown;status?:unknown}|null|undefined;
     if(job.tool==='exec'&&!feed&&(details?.timedOut===true||typeof details?.exitCode==='number'&&details.exitCode!==0))failed=true;
     facts={text,code:typeof details?.errorCode==='string'?details.errorCode:undefined,httpStatus:typeof details?.status==='number'?details.status:undefined,
      exitCode:typeof details?.exitCode==='number'?details.exitCode:undefined,detail:details?.timedOut===true?'timeout':undefined};
     if(feed){
      // Its time being up is how a monitor normally ends.
      const deadline=details?.timedOut===true,left=signal.aborted?'':await feed.finish();
      if(deadline)failed=false;
      job.note=monitorEnd(feed.view,deadline?'deadline':'exit',feed.timeoutMs/60_000)+(left?'\n'+left:'');
     }
    }catch(error){facts=failureFacts(error);text=error instanceof Error?error.message:String(error);failed=true;}
    if(!failed||!mayRetry||!facts||!classifyFailure(facts)?.transient||attempt>=failureRecoveryLimits.delaysMs.length||signal.aborted||job.released||this.host.record?.exiting())break;
    // The store decides eligibility before any delay, then fences the actual attempt after it.
    if(!await this.host.record?.retry?.(job,0,facts).catch(()=>false))break;
    job.note='일시적 실패 · 재시도 '+(attempt+1)+' 대기 중';this.host.changed(job);
    try{await waitForFailureRetry(attempt,signal);}catch{break;}
    if(job.state!=='running'||job.released||signal.aborted)break;
    const prepared=await this.host.record?.retry?.(job,attempt+1,facts).catch(()=>false);
    if(typeof prepared!=='function'||signal.aborted||job.released||job.state!=='running')break;
    replay=prepared;
    job.note='복구 재시도 '+(attempt+1);this.host.changed(job);
   }
   if(job.state!=='running'||job.released)return;
   // A restart cut it off: not an outcome. Its record stays running and the next Control takes it from there.
   if(failed&&(signal.aborted||this.host.record?.exiting())&&this.host.record?.releasing()){job.released=true;this.host.record.release(job);return;}
   job.state=signal.aborted?'cancelled':failed?'failed':'succeeded';job.finishedAt=Date.now();job.text=text;
   if(job.state==='failed'){const kind=classifyFailure(facts??{text})?.kind;if(kind)job.failure=kind;}
   this.host.record?.ended(job,facts);
   this.host.changed(job);
   if(job.state==='cancelled'||this.#waiting.has(job.id))return;
   this.host.deliver(job,this.#completionNotice(job));
  })();
 }
 /**
  * A foreground call of a `handoffTools` tool. It runs on a signal of its own that the turn's signal stops while the call is still
  * the turn's; when a user message arrives (or is waiting already) and the call is still running `handoffGraceMs` later, it becomes a
  * background job – the same running call, so nothing is started twice and its output is kept – and the call returns now. When no job
  * may start, legacy worker calls stay in the foreground. Interactive calls reserve their slot before starting instead.
  */
 async #foreground(tool:AgentTool,toolCallId:string,args:Record<string,unknown>,signal:AbortSignal|undefined,onUpdate:Parameters<AgentTool['execute']>[3]):Promise<AgentToolResult<unknown>>{
  signal?.throwIfAborted();
  const attention=this.host.attention!,policy=this.host.foreground,startedAt=Date.now();
  const controller=new AbortController(),own=AbortSignal.any([controller.signal,this.host.signal]);
  const stop=()=>controller.abort(signal?.reason);
  let reserved=false,attached=true,grace:NodeJS.Timeout|undefined,budget:NodeJS.Timeout|undefined;
  if(policy){const reason=this.#refusal();if(reason)throw new Error(reason);this.#reserved++;reserved=true;}
  const message=attention.next();
  signal?.addEventListener('abort',stop,{once:true});
  try{
   const record=this.host.record,link=tool.name==='exec'?record?.link(false):undefined;
   let handed:BackgroundJob|undefined;
   // Only a job is left running by a restart; a command still in the foreground stops with its run.
   if(link)link.releasing=()=>!!handed?.released||!!record?.releasing()&&handed?.state==='running';
   const run=()=>tool.execute(toolCallId,args as never,own,onUpdate?partial=>{if(attached)onUpdate(partial);}:undefined);
   const running=link?execLink.run(link,run):execLink.exit(run);
   const settled=running.then(()=>'done' as const,()=>'done' as const);
   const steered=message.arrived.then(()=>new Promise<'message'>(resolve=>{grace=setTimeout(()=>resolve('message'),asyncLimits.handoffGraceMs);grace.unref?.();}));
   const due=new Promise<'budget'>(resolve=>{if(policy?.budgetMs){budget=setTimeout(()=>resolve('budget'),policy.budgetMs);budget.unref?.();}});
   const why=await Promise.race([settled,steered,due]);
   if(why==='done'||own.aborted||this.#closed||!reserved&&this.#refusal()!==null)return await running;
   attached=false;
   signal?.removeEventListener('abort',stop);
   // handedOff is the legacy user-message notice on all surfaces. A budget handoff is an ordinary job there.
   const job=this.#open(tool.name,toolCallId,args,controller,startedAt,why==='message');
   this.#follow(job,()=>running,own);
   if(record){
    // Recorded first, then the runner is told to outlive this Control.
    await record.open(job,args,link).then(()=>{handed=job;if(link){link.keep=true;link.onKeep?.();}},()=>undefined);
    if(job.state!=='running')record.ended(job);
   }
   const text=why==='message'?handedOffText(job):'아직 진행 중 — 백그라운드 작업 '+job.id+'로 넘겼습니다. 끝나면 알려 드립니다. 결과 조회: jobs wait '+job.id+'.';
   return {content:[{type:'text',text}],details:{job:job.id,handedOff:true}};
  }finally{
   if(reserved)this.#reserved--;
   message.off();clearTimeout(grace);clearTimeout(budget);
   if(attached)signal?.removeEventListener('abort',stop);
  }
 }
 /** Completion is a signal; the original output is fetched only when needed. */
 #completionNotice(job:BackgroundJob):string{
  return '[AgentOS] 백그라운드 작업 '+job.id+' '+(job.state==='succeeded'?'완료':'실패')+' ('+seconds((job.finishedAt??Date.now())-job.startedAt)+'). 결과는 jobs action "wait" id "'+job.id+'"로 확인하세요.'+(job.note?'\n'+job.note:'');
 }
 #visible(){return [...this.list(),...this.host.peers?.()??[]].filter((job,i,all)=>all.indexOf(job)===i);}
 #line(job:BackgroundJob){return job.id+'  '+(job.interrupted?'interrupted':job.state)+'  '+job.label+'  ('+seconds((job.finishedAt??Date.now())-job.startedAt)+(job.state==='running'?' so far':'')+')'+jobMarks(job)+(job.state==='running'&&job.note?' · '+job.note:'');}
 #pick(input:{id?:string|undefined;ids?:string[]|undefined},fallback:()=>BackgroundJob[]):BackgroundJob[]{
  const ids=input.ids??(input.id?[input.id]:undefined);
  if(!ids)return fallback();
  return ids.map(id=>{const job=this.#jobs.get(id)??this.host.peers?.().find(peer=>peer.id===id);if(!job)throw new Error('No background job '+id+' in this run. jobs action "list" shows them.');return job;});
 }
 async wait(input:{id?:string|undefined;ids?:string[]|undefined;timeoutMs?:number|undefined;any?:boolean|undefined},signal?:AbortSignal):Promise<string>{
  const jobs=this.#pick(input,()=>this.#visible().filter(job=>job.state==='running'));
  if(!jobs.length)return 'No background jobs are running.';
  const open=jobs.filter(job=>job.state==='running');
  for(const job of open){this.#waiting.add(job.id);job.waits=(job.waits??0)+1;}
  // A user message ends the wait (at once when one already waits to be read): the jobs go on and report by themselves.
  const message=this.host.attention?.next();
  let interrupted=false,fresh=false;
  try{
   signal?.throwIfAborted();
   if(open.length){
    // New lines of a monitor end the wait: they are read at the next step.
    const lines=new Promise<void>(resolve=>{for(const job of open)if(job.monitor)this.#arrived.set(job.id,()=>{fresh=true;resolve();});});
    const all=Promise.race([lines,input.any?Promise.race(open.map(job=>job.done)):Promise.all(open.map(job=>job.done))]);
    let timer:NodeJS.Timeout|undefined;
    let stop=()=>{};const aborted=new Promise<void>(resolve=>{stop=resolve;signal?.addEventListener('abort',stop,{once:true});});
    const arrived=message?message.arrived.then(()=>{interrupted=true;}):new Promise<void>(()=>undefined);
    await Promise.race([all,new Promise<void>(resolve=>{timer=setTimeout(resolve,shortWait(input.timeoutMs??asyncLimits.waitMs,this.host.foreground));timer.unref?.();}),aborted,arrived]);
    clearTimeout(timer);signal?.removeEventListener('abort',stop);
   }
  }finally{message?.off();for(const job of open){this.#waiting.delete(job.id);this.#arrived.delete(job.id);job.waits=Math.max(0,(job.waits??1)-1);}}
  signal?.throwIfAborted();
  const finished=jobs.filter(job=>job.state!=='running'),running=jobs.length-finished.length;
  // Finished while waited for: the result is here, so nothing more is put into the run for it.
  // One that finished just before the wait began has its notice queued already: that is taken back.
  for(const job of finished){job.delivered=true;if(job.detached||job.recovered)this.host.readPeer?.(job);else{this.host.record?.read(job);this.host.retract?.(job);}}
  // Jobs still running when a user message ended the wait announce completion when they finish.
  return (jobs.length>1?finished.length+'/'+jobs.length+' finished'+(running?'; '+running+' still running':'')+'\n\n':'')+jobs.map(job=>this.#line(job)+(job.state==='running'?'':'\n'+(job.text??''))).join('\n\n---\n\n')+(interrupted&&running?'\n\n'+interruptedNote+' 아직 실행 중인 작업은 끝나면 상태를 알려 드립니다. 결과는 jobs wait로 읽을 수 있습니다.':fresh?'\n\n[AgentOS] 모니터의 새 출력이 와서 기다림을 멈췄습니다. 다음 단계에 들어옵니다.':running&&this.host.foreground?'\n아직 진행 중 — 끝나면 알려 드립니다.':'');
 }
 cancel(input:{id?:string|undefined;ids?:string[]|undefined}):string{
  const jobs=this.#pick(input,()=>this.#visible().filter(job=>job.state==='running')),stopped=jobs.filter(job=>this.#jobs.has(job.id)?this.#stop(job):this.host.cancelPeer?.(job));
  return stopped.length?'Cancelled '+stopped.map(job=>job.id+' ('+job.label+')').join(', ')+'.':'Nothing to cancel: '+(jobs.length?'those jobs had already finished.':'no job is running.');
 }
 #stop(job:BackgroundJob):boolean{
  if(job.state!=='running')return false;
  job.state='cancelled';job.finishedAt=Date.now();job.delivered=true;
  job.controller.abort(new DOMException('Background job cancelled','AbortError'));
  this.host.record?.ended(job);
  this.host.changed(job);
  return true;
 }
 /** Its time apart from a run is up: stopped, and recorded as failed (not as cancelled: the conversation is still told). */
 expire(job:BackgroundJob,why:string){
  if(job.state!=='running')return;
  job.state='failed';job.finishedAt=Date.now();job.text=why;
  job.controller.abort(new DOMException('Background job timed out','AbortError'));
  this.host.record?.ended(job);
  this.host.changed(job);
 }
 /** For a restart: the job is not stopped, its record is left to the next Control. */
 release(job:BackgroundJob){
  if(job.state!=='running'||job.released)return;
  job.released=true;job.controller.abort(new JobReleased());this.host.record?.release(job);
 }
 /** The run is ending: nothing new starts, and jobs still running are cancelled. Returns them. */
 close(keep?:(job:BackgroundJob)=>boolean):BackgroundJob[]{
  if(this.#closed)return [];this.#closed=true;
  if(this.host.record?.releasing()){for(const job of this.running())this.release(job);return [];}
  return this.running().filter(job=>!keep?.(job)&&this.#stop(job));
 }
 /** The `jobs` tool of the run. */
 tool():AgentTool{
  return {name:'jobs',label:'jobs',description:jobsDescription,parameters:Type.Unsafe<Record<string,unknown>>(z.toJSONSchema(JobsInput,{io:'input'})),executionMode:'parallel',replay:'never',
   execute:async(_id,args,signal)=>{
    signal?.throwIfAborted();
    const input=JobsInput.parse(args);
    const text=input.action==='list'?(this.#visible().length?this.#visible().map(job=>this.#line(job)).join('\n'):'No background jobs in this run yet.'):input.action==='wait'?await this.wait(input,signal):this.cancel(input);
    if(input.action==='cancel')await this.host.flushCancellation?.();
    return {content:[{type:'text',text}],details:null};
   }};
 }
}
