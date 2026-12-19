import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {isWorkerFailure,parseProviderFailure,sanitizeProviderMessage} from '@agent-os/providers/provider-errors';
import {redactSecretPatterns} from './secret-patterns.ts';

/*
 * A conversation the provider refuses with 400 invalid_request_error (2026-12-18: "Anthropic가 요청을 거부했습니다(400,
 * invalid_request_error) — invalid request", and every later message of that conversation failed the same way).
 *
 * 1. What the provider said (`providerMessage`, packages/providers provider-errors.ts) is shown with the failure: one line
 *    "공급자 메시지: …" right after the classified text, masked again here (secret patterns, known secrets). It is data for the owner
 *    and the records (run.finished `providerMessage`); texts that go back to a model (a parent's notice, a retry note) leave it out
 *    (withoutProviderMessage).
 * 2. Root cause found in that conversation: a tool result marked as an error (`is_error: true`) that carried a screenshot. It was the
 *    only error result with an image in the conversation and every request after it was refused, while the same transcript without
 *    it went through. `providerSafeView` sends such a result as a normal one whose text says it failed, so the image still reaches
 *    the model.
 * 3. Any other refusal of the request (400 invalid_request_error, not a context overflow) is answered once per run by sending the
 *    same context repaired (`repairForProvider`): interrupted or failed replies and empty blocks left out, tool calls and results
 *    paired again and kept next to each other, older images (and images of error results) turned into a short text, and the
 *    message the provider names ("messages.12…") cleaned harder. Only the request changes, never the stored transcript; the run
 *    records what was repaired (run.repaired) and the conversation's later runs send the repaired view from the start.
 */

type Block={type:string;text?:string;[key:string]:unknown};
type Loose={role:string;content?:unknown;stopReason?:unknown;isError?:unknown;toolCallId?:unknown;[key:string]:unknown};

// ---- 1. the provider's message ----
export const providerMessageLabel='공급자 메시지: ';
/** The provider's message cleaned once more on the host: secret patterns and the run's known secrets masked, one line, 300 characters. */
export function hostProviderMessage(text:string|undefined,secrets:readonly string[]=[]):string|undefined{
 if(!text?.trim())return undefined;
 const clean=sanitizeProviderMessage(redactSecretPatterns(sanitizeProviderMessage(text,secrets,2000),'[가림]').text,secrets);
 return clean||undefined;
}
/** The failure text with the provider's message on its own line after the first one (the classified text with its code). */
export function withProviderMessage(failure:string,message:string|undefined):string{
 if(!message)return failure;
 const cut=failure.indexOf('\n'),line=providerMessageLabel+message;
 return cut<0?failure+'\n'+line:failure.slice(0,cut)+'\n'+line+failure.slice(cut);
}
/** The provider's message a failure text carries, or undefined. */
export const providerMessageOf=(failure:string|null|undefined)=>new RegExp('^'+providerMessageLabel+'(.+)$','m').exec(failure??'')?.[1];
/** The failure text without the provider's message: what a model may read (a parent's notice, a retry note, an agent report). */
export const withoutProviderMessage=<T extends string|null|undefined>(failure:T):T=>(typeof failure==='string'?failure.replace(new RegExp('\\n'+providerMessageLabel+'[^\\n]*','g'),''):failure) as T;

// ---- 2. the root cause: images in error results ----
export const errorResultNote='[AgentOS] This tool call failed (reported as an error). Its output, including the image, follows.';
/** Error results with images become normal results that say they failed (the provider refused `is_error` results carrying images). */
export function providerSafeView(messages:AgentMessage[]):AgentMessage[]{
 const list=messages as unknown as Loose[];
 const risky=(message:Loose)=>message.role==='toolResult'&&message.isError===true&&Array.isArray(message.content)&&(message.content as Block[]).some(block=>block?.type==='image');
 if(!list.some(risky))return messages;
 return list.map(message=>risky(message)?{...message,isError:false,content:[{type:'text',text:errorResultNote},...message.content as Block[]]}:message) as unknown as AgentMessage[];
}

/**
 * The images a request may carry: the newest ones up to a total size and count, older ones become a short text placeholder in the
 * request only (the transcript keeps them). A long conversation collects screenshots and attachments (browser, view_image, pasted
 * pictures) that are sent again with every request; past AgentOS's request cap (model-auth-validation.ts, 16 MB of JSON) or the
 * provider's own limits every request then fails the same way ("JSON input is too large"). Sizes are of the base64 data.
 */
export const imageBudget={bytes:8*1024*1024,count:40} as const;
export const prunedImageText='[이전 이미지: 요청 크기 한도 때문에 이 요청에서는 생략됨 — 다시 봐야 하면 파일을 다시 여세요]';
export function imageBudgetView(messages:AgentMessage[],budget:{bytes:number;count:number}=imageBudget):AgentMessage[]{
 const list=messages as unknown as Loose[];
 let bytes=0,count=0,dropped=false;
 const keep=new Set<Block>();
 for(let i=list.length-1;i>=0;i--){
  const content=list[i]!.content;
  if(!Array.isArray(content))continue;
  for(let j=content.length-1;j>=0;j--){
   const block=(content as Block[])[j]!;
   if(block?.type!=='image')continue;
   const size=typeof block.data==='string'?block.data.length:0;
   if(count<budget.count&&bytes+size<=budget.bytes){keep.add(block);bytes+=size;count++;}else dropped=true;
  }
 }
 if(!dropped)return messages;
 return list.map(message=>{
  const content=message.content;
  if(!Array.isArray(content)||!(content as Block[]).some(block=>block?.type==='image'&&!keep.has(block)))return message;
  return {...message,content:(content as Block[]).map(block=>block?.type==='image'&&!keep.has(block)?{type:'text',text:prunedImageText}:block)};
 }) as unknown as AgentMessage[];
}

// ---- 3. the one-time repair ----
/** Whether a failed reply is a refused request a repair may fix: 400 invalid_request_error that is not a context overflow. */
export function refusedRequest(errorMessage:unknown):boolean{
 if(!isWorkerFailure(errorMessage))return false;
 const failure=parseProviderFailure(errorMessage);
 return failure.type==='invalid_request_error'&&(failure.status===undefined||failure.status===400)&&!/prompt is too long|context window|max_tokens/.test(failure.reason);
}
export const repairedImageText='[이전 이미지: 공급자가 요청을 거부해 복구하면서 생략됨]';
export interface RepairStats {
 /** Interrupted or failed replies (and replies with nothing in them) left out. */placeholders:number;
 /** Empty text blocks left out. */emptyBlocks:number;
 /** Tool calls without a result, and results without their call, left out. */orphanCalls:number;orphanResults:number;
 /** Tool results moved back right after the reply that called them. */moved:number;
 /** Images turned into text (older ones and those of error results). */images:number;
 /** The request message index the provider named (messages.N), and whether it was found in the transcript. */pointed:number|null;pointedFound:boolean;
}
const isEmptyText=(block:Block)=>block?.type==='text'&&!String(block.text??'').trim();
const blocksOf=(message:Loose):Block[]=>Array.isArray(message.content)?message.content as Block[]:[];
/** The messages of the transcript behind each message of the provider request, as the Anthropic conversion builds it. */
function requestIndex(list:readonly Loose[]):Loose[][]{
 const out:Loose[][]=[];
 for(const message of list){
  if(message.role==='system')continue;
  if(message.role==='assistant'&&(message.stopReason==='error'||message.stopReason==='aborted'))continue;
  if(message.role==='user'&&(typeof message.content==='string'?!message.content.trim():!blocksOf(message).length))continue;
  // Results that follow each other go in one user message.
  if(message.role==='toolResult'&&out.at(-1)?.at(-1)?.role==='toolResult'){out.at(-1)!.push(message);continue;}
  out.push([message]);
 }
 return out;
}
/** The repaired messages of a request the provider refused, and what changed. `keepImages`: newest images kept. */
export function repairForProvider(messages:AgentMessage[],providerMessage?:string,options:{keepImages?:number}={}):{messages:AgentMessage[];stats:RepairStats}{
 const keepImages=options.keepImages??2,list=messages as unknown as Loose[];
 const stats:RepairStats={placeholders:0,emptyBlocks:0,orphanCalls:0,orphanResults:0,moved:0,images:0,pointed:null,pointedFound:false};
 // (d) The message the provider named, found before anything moves.
 const named=/\bmessages\.(\d+)\b/.exec(providerMessage??'');
 const pointed=new Set<Loose>();
 if(named){stats.pointed=Number(named[1]);for(const message of requestIndex(list)[stats.pointed]??[])pointed.add(message);stats.pointedFound=pointed.size>0;}
 // A copy of a named message stays named.
 const mark=(from:Loose,to:Loose)=>{if(pointed.has(from))pointed.add(to);return to;};
 // (a) Interrupted and failed replies, empty blocks, and messages left with nothing.
 let out:Loose[]=[];
 for(const message of list){
  if(message.role==='system'||!Array.isArray(message.content)){
   if(message.role==='user'&&typeof message.content==='string'&&!message.content.trim()){stats.placeholders++;continue;}
   out.push(message);continue;
  }
  if(message.role==='assistant'&&(message.stopReason==='error'||message.stopReason==='aborted')){stats.placeholders++;continue;}
  const blocks=blocksOf(message),kept=blocks.filter(block=>!isEmptyText(block)&&!(pointed.has(message)&&message.role==='assistant'&&block?.type==='thinking'));
  stats.emptyBlocks+=blocks.filter(isEmptyText).length;
  if(!kept.length&&message.role!=='toolResult'){stats.placeholders++;continue;}
  out.push(kept.length===blocks.length?message:mark(message,{...message,content:message.role==='toolResult'&&!kept.length?[{type:'text',text:'(no output)'}]:kept}));
 }
 // (b) Each reply's tool calls with their results right after it; calls without a result and results without a call left out.
 const paired:Loose[]=[];
 for(let index=0;index<out.length;index++){
  const message=out[index]!;
  if(message.role==='toolResult'){stats.orphanResults++;continue;}
  if(message.role!=='assistant'){paired.push(message);continue;}
  const calls=blocksOf(message).filter(block=>block?.type==='toolCall').map(block=>String(block.id));
  if(!calls.length){if(blocksOf(message).some(block=>block?.type==='text'))paired.push(message);else stats.placeholders++;continue;}
  // Its results: the tool results up to the next reply (a message steered in between them stays, after them).
  const results=new Map<string,Loose>(),between:Loose[]=[];
  let next=index+1;
  for(;next<out.length&&out[next]!.role!=='assistant';next++){
   const item=out[next]!;
   if(item.role==='toolResult'&&calls.includes(String(item.toolCallId))&&!results.has(String(item.toolCallId))){if(between.length)stats.moved++;results.set(String(item.toolCallId),item);}
   else if(item.role==='toolResult')stats.orphanResults++;
   else between.push(item);
  }
  const answered=blocksOf(message).filter(block=>block?.type!=='toolCall'||results.has(String(block.id)));
  stats.orphanCalls+=calls.filter(id=>!results.has(id)).length;
  if(answered.some(block=>block?.type==='text'||block?.type==='toolCall'))paired.push(answered.length===blocksOf(message).length?message:mark(message,{...message,content:answered}));
  else stats.placeholders++;
  for(const id of calls)if(results.has(id)&&answered.some(block=>block?.type==='toolCall'&&String(block.id)===id))paired.push(results.get(id)!);
  paired.push(...between);
  index=next-1;
 }
 out=paired;
 // (c) Only the newest images stay; images of error results and of the named message become text.
 let seen=0;
 for(let index=out.length-1;index>=0;index--){
  const message=out[index]!;
  if(!blocksOf(message).some(block=>block?.type==='image'))continue;
  const harsh=(message.role==='toolResult'&&message.isError===true)||pointed.has(message);
  const content=blocksOf(message).slice().reverse().map(block=>{
   if(block?.type!=='image')return block;
   if(!harsh&&seen<keepImages){seen++;return block;}
   stats.images++;return {type:'text',text:repairedImageText};
  }).reverse();
  out[index]={...message,content};
 }
 return {messages:out as unknown as AgentMessage[],stats};
}
/** Whether the repair changed anything. */
export const repairedSomething=(stats:RepairStats)=>stats.placeholders+stats.emptyBlocks+stats.orphanCalls+stats.orphanResults+stats.moved+stats.images>0||stats.pointedFound;
