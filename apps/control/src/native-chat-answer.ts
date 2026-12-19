import {AppError} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {answeredQuestion,isConfirmCard,type AsyncAsk} from './native-async.ts';

/*
 * A question answered in the chat instead of on its card (owner request 2026-12-19: "질문한 내용을 사용자가 폼이 아닌 직접 대답하면
 * 질문을 철회하고 이어서 처리"). While an ask_user question of the conversation is open, a plain message of the person the agent works
 * for is taken as its answer: the question closes as answered (`via:'chat'`, every card says "💬 채팅으로 답함"), a call waiting for it
 * returns that message, and otherwise the run (or the next run, when the run has ended) reads it as the answer to that question.
 *
 * - Which question: the newest open one of the conversation. A chat message is not addressed to one card, and the newest question is the
 *   one the agent just asked (the one on screen); older ones stay open and keep their cards.
 * - Never a confirmation card (a tool call, the plan approval: only their buttons decide), an MCP server's elicitation (its answer
 *   goes to a third-party server) or a poll (votes of several people; a typed message is no vote). A survey takes it as text.
 * - Which messages: anything typed, short ones ("ㅇㅋ", "잠깐") included; not a form answer ("질문: …"), a `/command` (or `/btw`),
 *   pictures alone, a message held or sent "끝난 뒤 보내기" (followUp), or AgentOS's own notes.
 * - Who: the owner; a chat user when the run works for them, or a manager when the run is the owner's or an automation's. Anyone else
 *   (a member, a guest) is told the message was not taken as the answer; the question keeps waiting.
 * - `agent.chatAnswersQuestions` (default on) switches it off: then only the cards answer, as before.
 */

type Store={get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>};
export const chatAnswersFile='native-chat-answers.json';

/** agent.chatAnswersQuestions: on unless switched off (an unreadable file means on). */
export async function readChatAnswersQuestions(store:Pick<Store,'get'>|undefined):Promise<boolean>{
 try{
  const text=await store?.get(chatAnswersFile);
  if(text===undefined)return true;
  return (JSON.parse(text) as {enabled?:unknown}).enabled!==false;
 }catch{return true;}
}
/** Row for agentos-settings.ts: `...chatAnswerSettingRows(this.deps.store)`. */
export function chatAnswerSettingRows(store:Store){
 return [{
  key:'agent.chatAnswersQuestions',group:'에이전트',
  description:'에이전트가 ask_user로 물은 질문에 카드·폼 대신 채팅 메시지로 답하면, 가장 최근 열린 질문의 답으로 보고 그 질문을 닫은 뒤 이어서 진행합니다(카드에는 "💬 채팅으로 답함"). 확인 카드(도구 허용·계획 승인)와 투표는 카드에서만 답합니다. 끄면 카드·폼으로만 답합니다. 기본 켜짐.',
  values:'true | false',who:'manager' as const,
  read:async()=>readChatAnswersQuestions(store),
  parse:(input:unknown)=>{
   if(input===true||input==='true'||input==='on'||input==='켜기')return true;
   if(input===false||input==='false'||input==='off'||input==='끄기')return false;
   throw new AppError('invalid_input','true 또는 false여야 합니다.',422);
  },
  write:async(value:unknown)=>{await store.set(chatAnswersFile,JSON.stringify({enabled:value===true}));},
 }];
}

/** What a message says when only pictures were sent (the web, Discord, Telegram, Slack): never an answer. */
const pictureOnly=new Set(['사진을 보냈습니다.','(사진만 보냈습니다. 사진을 보고 무엇을 원하는지 판단하거나 물어보세요.)']);
/** Whether a typed message may answer a question by itself (see the rules above); `pictures`: how many came with it. */
export function chatAnswerable(message:string,pictures=0):boolean{
 const text=message.trim();
 if(!text||text.startsWith('/')||answeredQuestion(text)!==null)return false;
 return !(pictures>0&&pictureOnly.has(text));
}
/** The question a chat message answers among a conversation's open ones (oldest first): the newest that a chat message may answer. */
export function chatTarget(open:readonly AsyncAsk[]):AsyncAsk|undefined{
 return [...open].reverse().find(ask=>ask.state==='waiting'&&!ask.formOnly&&!isConfirmCard(ask.question)&&ask.question.kind!=='poll');
}
/**
 * Whether `by`'s chat message answers `ask`: `answer`; `refused` (a member or guest: told so, the question keeps waiting); `none` (no
 * person: an automation, an MCP client, AgentOS itself – the message simply is no answer).
 */
export function chatSender(ask:Pick<AsyncAsk,'requester'>,by:NativeRequester|null):'answer'|'refused'|'none'{
 if(!by)return 'none';
 if(by.kind==='owner')return 'answer';
 if(by.kind!=='discord'&&by.kind!=='telegram'&&by.kind!=='slack')return 'none';
 if(by.guest)return 'refused';
 const owner=ask.requester?.kind==='orchestrator'?ask.requester.on:ask.requester;
 if(owner&&owner.kind===by.kind&&owner.userId===by.userId)return 'answer';
 return by.manager&&(!owner||owner.kind==='owner'||owner.kind==='automation')?'answer':'refused';
}

const line=(value:string,max:number)=>{const text=value.replace(/\s+/g,' ').trim();return text.length>max?text.slice(0,max-1)+'…':text;};
/** Added to "Question … was answered" when the answer is a chat message (ask_user, ask_wait). */
export const chatAnsweredTail=' with a chat message (typed in the conversation, not on the card; the question is closed). Take it as the answer if it answers the question; if it is something else (a new instruction, "wait"), follow it and ask again when you still need the answer';
/** What the working run reads when a chat message answered its question and no call waited for it. */
export function chatAnswerNote(ask:AsyncAsk,message:string,current:boolean):string{
 return '[AgentOS] 질문 '+ask.id+'("'+line(ask.question.question,200)+'"'+(current?'':', 이전 실행에서 보낸 질문')+')에 채팅으로 답이 왔습니다: '+message+'\n(카드가 아닌 채팅 메시지라 이 답으로 질문을 닫았습니다. 답이 아니라 다른 지시라면 그 지시를 따르고, 답이 아직 필요하면 다시 물으세요.)';
}
/** Added to the message that starts the next run when it answered a question in the chat. */
export function chatNextNote(ask:AsyncAsk):string{
 return '\n\n[AgentOS] 이 메시지는 질문 '+ask.id+'(이전 실행에서 보낸 질문: "'+line(ask.question.question,200)+'")에 채팅으로 답한 것으로 보고 그 질문을 닫았습니다. 그 질문을 보낸 뒤 하던 일을 확인하고 이 답에 따라 이어서 진행하세요. 답이 아니라 다른 지시라면 그 지시를 따르세요.';
}
/** Added to a chat message from someone who may not answer the open question. */
export function chatRefusedNote(ask:AsyncAsk):string{
 return '\n\n[AgentOS] 질문 '+ask.id+'("'+line(ask.question.question,120)+'")이 답을 기다리고 있지만, 이 메시지를 보낸 사람은 그 질문에 답할 수 있는 사람(요청자)이 아니어서 답으로 보지 않았습니다. 질문은 계속 열려 있습니다.';
}
/** How a card shows an answer given in the chat. */
export function chatAnswerShown(summary:string):string{return '💬 채팅으로 답함'+(summary?': '+summary:'');}
/** The question a message answers (NativeAgentService.answerTarget): `chat` when found as a chat answer; `refused` when its sender may not answer it. */
export interface AnswerTarget {ask:AsyncAsk;chat:boolean;refused?:boolean}
