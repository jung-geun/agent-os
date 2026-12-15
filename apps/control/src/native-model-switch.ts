import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {shortModelName} from '@agent-os/contracts/native-failover';
import {writeOutLoop,type Binding,type Loose} from './native-failover.ts';

/*
 * A model chosen while a run works (owner decision 2026-12-15: "작업 중에 모델을 바꾸면 바로가 아니라 다음 턴부터"). Nothing is
 * refused any more: the conversation's own model is stored at once (the next run and new sub-agents use it) and the running main run
 * picks it up right before its next model request (pi-agent-core `prepareRequest`, NativeAgentService.runAgent):
 *
 * - the reply streaming now and the tool calls of its turn finish on the model they started on; the next request goes to the new one;
 * - the run keeps its agent, tools, todo list, background jobs, children and budgets — only the model, its account, its window
 *   (compaction is measured against the new one before that request) and the effort change; usage is recorded per request with the
 *   model that served it;
 * - the transcript goes on as it is. What only the old model can read back is left out of the requests the new one gets
 *   (`switchedView`): reasoning blocks, signatures and provider replay state of replies another model wrote, and the tool calls of the
 *   loop in progress that another model (or the same model without reasoning) made are written out as text, as failover does when it
 *   carries a transcript to another model (native-failover.ts `writeOutLoop`). A Claude with thinking needs its own signed reasoning
 *   in front of the tool calls of the loop it continues, so it is given the loop as text and starts its own from there.
 *
 * Sub-agents that already work keep their model (only main runs look at the conversation's choice); a project's orchestrator follows
 * the same rule as any main conversation. A pending change can be chosen again (the newest wins) or taken back (`/model cancel`).
 */

/** The key of a conversation's own model choice ('' while it follows the default), to tell whether it changed since the run read it. */
export const choiceKey=(binding:Binding|null|undefined)=>binding?binding.connectionId+'|'+binding.model:'';
/** The model identity a reply carries (and pi-ai compares to decide what it can replay). */
export interface WireModel {provider:string;api:string;id:string}

/**
 * The messages of a request to `model` with what only another model (or setting) can read back left out. Unchanged (the same array)
 * when every reply is the model's own, so a run that never switched sends exactly what it did before. `thinking`: whether this
 * request reasons; then the loop's tool calls made without reasoning are written out too (a reasoning Claude cannot continue them).
 */
export function switchedView(messages:AgentMessage[],model:WireModel,thinking:boolean):AgentMessage[]{
 const list=messages as unknown as Loose[];
 const loop=new Set(list.slice(list.findLastIndex(message=>message.role==='user')+1));
 const calls=(message:Loose)=>Array.isArray(message.content)&&message.content.some(block=>(block as {type?:unknown})?.type==='toolCall');
 const other=(message:Loose)=>message.provider!==model.provider||message.api!==model.api||message.model!==model.id;
 // Within the loop in progress only: a reply of this model made without reasoning (pi-agent-core records each reply's thinkingLevel).
 const unthought=(message:Loose)=>thinking&&loop.has(message)&&message.thinkingLevel==='off'&&calls(message);
 const foreign=(message:Loose)=>message.role==='assistant'&&(other(message)||unthought(message));
 if(!list.some(foreign))return messages;
 return writeOutLoop(list,foreign) as unknown as AgentMessage[];
}

/** The short name a notice uses: "Opus 5.5" for "Claude Opus 5.5". */
export const switchName=(name:string|undefined|null,id:string)=>shortModelName(name&&name.trim()?name:id);
/** What the requester reads after choosing a model while the conversation works. */
export function pendingReply(toName:string,runName:string|null){
 return '진행 중인 작업은 '+(runName?runName+'(으)로 ':'지금 모델로 ')+'이번 턴을 마치고, **다음 턴부터 '+toName+'(으)로 바뀝니다.** 다시 고르면 마지막 선택이 적용되고, `/model cancel`로 취소합니다.';
}
/** The notice of a change the run applied (shown in the conversation and the chats). */
export function appliedLine(fromName:string,toName:string,turn:number,effort?:{from:string|null;to:string|null}){
 const effortText=effort?' (effort '+(effort.from??'off')+' → '+(effort.to??'off')+')':'';
 return fromName===toName?'🔁 '+turn+'번째 턴부터 '+toName+effortText+'로 이어서 작업합니다':'🔁 '+turn+'번째 턴부터 '+toName+'(으)로 이어서 작업합니다 ('+fromName+'에서 변경)'+effortText;
}
