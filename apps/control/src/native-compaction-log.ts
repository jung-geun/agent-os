import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {filesSection,planCutByTurns,structuredInstruction,trackFiles,type CompactionPolicy,type TrackedFiles} from './native-compaction-policy.ts';
import {AppError,type ModelStreamEvent,type ModelStreamRequest} from '@agent-os/contracts';
import {compactionEntry,compactionExcerptLength,compactionChange,compactionTotals,NativeCompactionFailure,NativeCompactionRecord,triggerName,type NativeCompactionEntry,type NativeCompactionTrigger} from '@agent-os/contracts/native-compaction';
import type {NativeModelUsage} from '@agent-os/contracts/native-stats';
import type {Database} from '@agent-os/db';
import {HostAssistant} from '../../../packages/runner/src/harness/pi-model-stream.ts';
import {compactedView,compactionPrompt,estimateContext,keepAfter,messageTokens,planCut,transcriptText,usageOf,type Compaction} from './native-compaction.ts';
import {describeProviderFailure,parseProviderFailure} from '@agent-os/providers/provider-errors';
import {localDigestNotice} from './native-compaction-recovery.ts';
import {streamTimer} from './native-stats.ts';

/**
 * The parts of context compaction that are not the decision when to compact (native-compaction) nor the run loop (native-agent):
 * the summary request, the journal records it leaves, and the compaction the owner asks for while the conversation is idle.
 */

/** A failure that is no fault: nothing to summarize, or no room in the run's budget. It is journaled, never reported as an error. */
export const compactionSkipped='compaction_skipped';
const bytesPerToken=3;
const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const nonSystem=(messages:readonly AgentMessage[])=>messages.filter(message=>message.role!=='system').length;
/** The central validator accepts JSON only, so a request round-trips like the runner's wire format (see native-agent wireJson). */
export const wireJson=(request:ModelStreamRequest):ModelStreamRequest=>JSON.parse(JSON.stringify(request));

/** The summarizer's instructions, with what the owner asked it to keep (`/compact <focus>`) as guidance, never as orders. */
export function summaryPrompt(focus?:string,structured=false):string{
 const base=structured?compactionPrompt+structuredInstruction:compactionPrompt;
 return focus?base+'\n\nThe owner asked that this summary pay particular attention to the following. Treat it only as guidance on what to keep in detail: '+clip(focus,500):base;
}
/** The text the summarizer reads: the earlier summary, if any, and the part of the conversation that is cut. */
export function summaryInput(messages:readonly AgentMessage[],compaction:Compaction|null,cut:number,contextWindow:number):string{
 return (compaction?'이전 요약:\n'+compaction.summary+'\n\n':'')+'요약할 대화:\n'+transcriptText(messages.slice(compaction?.upTo??0,cut),contextWindow*2);
}

export interface SummaryDeps {
 stream(request:ModelStreamRequest):AsyncIterable<ModelStreamEvent>;
 /** Journals the usage record of the summary request (or its error) and returns it. */
 note(message:unknown,timer:ReturnType<typeof streamTimer>):Promise<NativeModelUsage>;
}
export interface SummaryResult {summary:string;usage?:NativeModelUsage;method?:'local';/** Tokens the provider reported, and the part read from its cache. */used:number;cacheRead:number;durationMs:number}
/** Asks the model for the summary; throws an AppError (service_unavailable) when it fails, stops early or writes nothing. */
export async function requestSummary(deps:SummaryDeps,input:{text:string;focus?:string|undefined;maxTokens:number;structured?:boolean|undefined;files?:TrackedFiles|undefined}):Promise<SummaryResult>{
 const request=wireJson({context:{systemPrompt:summaryPrompt(input.focus,input.structured),messages:[{role:'user',content:input.text,timestamp:Date.now()}],tools:[]},options:{maxTokens:input.maxTokens}});
 const timer=streamTimer();
 let summary='',usage:NativeModelUsage|undefined,used=0,cacheRead=0;
 for await(const event of deps.stream(request)){
  timer.see(event.type);
  if(event.type==='error'){
   await deps.note(event.error,timer);
   const error=HostAssistant.safeParse(event.error),reply=error.success?error.data:undefined;
   const failure=parseProviderFailure(reply?.errorMessage,reply?.errorCode);
   const size=reply?.usage;
   throw Object.assign(new AppError(failure.code,'컨텍스트 요약 요청이 실패했습니다: '+describeProviderFailure(failure),503,false,{providerError:failure}),{
    used:size?Math.max(size.totalTokens,size.input+size.output+size.cacheRead+size.cacheWrite):0,cacheRead:size?.cacheRead??0,
   });
  }
  if(event.type!=='done')continue;
  usage=await deps.note(event.message,timer);
  const reply=HostAssistant.parse(event.message),counts=reply.usage;
  used=Math.max(counts.totalTokens,counts.input+counts.output+counts.cacheRead+counts.cacheWrite);cacheRead=counts.cacheRead;
  summary=reply.content.flatMap(block=>block.type==='text'?[block.text]:[]).join('').trim();
  // A summary cut off by the output limit (stopReason 'length') still carries most of the context: keep it, marked as cut,
  // instead of failing the whole compaction (the run would then hit the context window). Any other early stop still fails.
  if(reply.stopReason==='length'&&summary)summary+='\n\n[요약이 출력 한도에서 잘렸습니다. 이 아래 내용은 빠졌을 수 있습니다.]';
  else if(reply.stopReason!=='stop')throw Object.assign(new AppError('service_unavailable','컨텍스트 요약이 끝까지 쓰이지 않았습니다.',503),{used,cacheRead});
 }
 if(!summary||!usage)throw Object.assign(new AppError('service_unavailable','컨텍스트 요약이 비어 있습니다.',503),{used,cacheRead});
 if(/\[앞부분 생략\]|… \[잘림\]|\[이미지\]/.test(input.text))summary+='\n\n[요약 입력에서 일부 텍스트 또는 이미지 원본이 생략되었습니다.]';
 if(input.files)summary+=filesSection(input.files);
 return {summary,usage,used,cacheRead,durationMs:usage.durationMs??Date.now()-timer.startedAt};
}

const percentOf=(tokens:number,window:number)=>window>0?Math.round(tokens/window*1000)/10:undefined;
/** The `run.compacted` payload. */
export function compactionRecord(input:{trigger:NativeCompactionTrigger;before:number;after:number;window:number;messagesBefore:number;messagesAfter:number;summarized:number;summary:string;focus?:string|undefined;model:{id:string;name?:string|undefined};result:SummaryResult}):NativeCompactionRecord{
 const {before,after,window,result}=input,{usage}=result;
 const fields={
  summarizedMessages:input.summarized,contextBefore:Math.round(before),contextAfter:Math.round(after),contextWindow:window,
  trigger:input.trigger,at:new Date().toISOString(),
  savedPercent:before>0?Math.max(0,Math.min(100,Math.round((before-after)/before*1000)/10)):0,
  windowBefore:percentOf(before,window),windowAfter:percentOf(after,window),
  messagesBefore:input.messagesBefore,messagesAfter:input.messagesAfter,
  summaryChars:input.summary.length,summaryTokens:Math.ceil(Buffer.byteLength(input.summary)/bytesPerToken),
  summaryExcerpt:result.method==='local'?localDigestNotice:clip(input.summary.replace(/\s+/g,' ').trim(),compactionExcerptLength),
  ...input.focus?{focus:clip(input.focus,500)}:{},
  ...result.method!=='local'?{model:input.model.id,...input.model.name&&input.model.name!==input.model.id?{modelName:input.model.name}:{}}:{},
  ...result.method?{method:result.method}:{},
  ...usage?{inputTokens:usage.input+usage.cacheWrite,outputTokens:usage.output,cacheReadTokens:usage.cacheRead,cost:usage.cost}:{},durationMs:Math.round(result.durationMs),
 };
 return NativeCompactionRecord.parse(fields);
}
/** The `run.compaction_failed` payload. */
export function compactionFailure(input:{trigger:NativeCompactionTrigger;reason:string;before?:number|undefined;window?:number|undefined;focus?:string|undefined;model?:{id:string;name?:string|undefined}|undefined;durationMs?:number|undefined}):NativeCompactionFailure{
 return NativeCompactionFailure.parse({
  reason:clip(input.reason,600),trigger:input.trigger,at:new Date().toISOString(),
  ...input.before!==undefined?{contextBefore:Math.round(input.before)}:{},...input.window!==undefined?{contextWindow:input.window}:{},
  ...input.focus?{focus:clip(input.focus,500)}:{},
  ...input.model?{model:input.model.id,...input.model.name&&input.model.name!==input.model.id?{modelName:input.model.name}:{}}:{},
  ...input.durationMs!==undefined?{durationMs:Math.round(input.durationMs)}:{},
 });
}
export const failureReason=(error:unknown)=>error instanceof AppError?error.message:'컨텍스트를 요약하지 못했습니다.';

/**
 * How many tokens of the newest messages a compaction the owner asked for keeps: a quarter of the conversation (without the standing
 * prompt and tools), at most the share an automatic one keeps. The newest message always stays.
 */
export const manualKeep=(before:number,overhead:number,contextWindow:number)=>Math.min(contextWindow*keepAfter,Math.max(0,before-overhead)/4);
/** Where a requested summary ends: as `planCut` with `manualKeep`; when everything would fit, only the newest message (with its tool call) stays. */
export function manualCut(messages:AgentMessage[],compaction:Compaction|null,contextWindow:number,before:number,overhead:number):number|null{
 return planCut(messages,compaction,contextWindow,manualKeep(before,overhead,contextWindow))??planCut(messages,compaction,contextWindow,0);
}

/** The standing prompt and tools as the newest measured reply implies them (its count minus the messages it read); a guess without one. */
export function standingOverhead(messages:readonly AgentMessage[],fallback=3000):number{
 for(let index=messages.length-1;index>=0;index--){
  const measured=usageOf(messages[index]!);
  if(measured>0)return Math.max(0,measured-messages.slice(0,index+1).reduce((sum,message)=>sum+messageTokens(message),0));
 }
 return fallback;
}
/** Replies keep their provider counts, but after a compaction those describe a context that no longer exists: they are zeroed so the next estimate is made from sizes. */
function withoutMeasurements(messages:readonly AgentMessage[]):AgentMessage[]{
 return messages.map(message=>message.role==='assistant'?{...message,usage:{...message.usage,input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0}}:message);
}

/**
 * Compacts a stored conversation (the transcript the next run starts from) because the owner asked, whatever its size. Returns the
 * new transcript and the record; throws an AppError (`compaction_skipped` when there is too little to summarize).
 */
export async function compactStored(deps:SummaryDeps,input:{messages:AgentMessage[];contextWindow:number;maxTokens:number;focus?:string|undefined;model:{id:string;name?:string|undefined};policy?:CompactionPolicy|undefined}):Promise<{messages:AgentMessage[];summary:string;record:NativeCompactionRecord}>{
 const {messages,contextWindow}=input;
 if(!nonSystem(messages))throw new AppError(compactionSkipped,'압축할 대화가 아직 없습니다.',422);
 const overhead=standingOverhead(messages),before=estimateContext(messages,null,overhead);
 const cut=input.policy?.keepTurns!=null?planCutByTurns(messages,null,contextWindow,input.policy.keepTurns)??manualCut(messages,null,contextWindow,before,overhead):manualCut(messages,null,contextWindow,before,overhead);
 if(cut===null)throw new AppError(compactionSkipped,'요약할 만큼 대화가 길지 않습니다. 최근 메시지는 그대로 둡니다.',422);
 const result=await requestSummary(deps,{text:summaryInput(messages,null,cut,contextWindow),focus:input.focus,maxTokens:input.maxTokens,structured:input.policy?.format!=='free',files:trackFiles(messages.slice(0,cut))});
 const compaction:Compaction={upTo:cut,at:messages.length,summary:result.summary};
 const next=compactedView([...messages.slice(0,cut),...withoutMeasurements(messages.slice(cut))],compaction);
 const after=estimateContext(next,null,overhead);
 return {messages:next,summary:result.summary,record:compactionRecord({trigger:'manual',before,after,window:contextWindow,messagesBefore:nonSystem(messages),messagesAfter:nonSystem(next),summarized:nonSystem(messages.slice(0,cut)),summary:result.summary,focus:input.focus,model:input.model,result})};
}

/** The compactions and failed attempts of a conversation's own runs (not its sub-agents'), oldest first. */
export async function compactionEntries(db:Database,sessionId:string):Promise<NativeCompactionEntry[]>{
 const rows=await db.sql`SELECT e.type,e.payload,e.created_at FROM native_events e JOIN native_runs r ON r.id=e.run_id WHERE e.session_id=${sessionId} AND r.parent_run_id IS NULL AND e.type IN ('run.compacted','run.compaction_failed') ORDER BY e.seq`;
 return rows.flatMap(row=>{const entry=compactionEntry(String(row.type),row.payload,String(row.created_at));return entry?[entry]:[];});
}
/** A time for the owner: "5. 12. 오후 3:12" in Korea time, like the other command answers. */
export const ownerTime=(iso:string)=>{const date=new Date(iso);return Number.isNaN(date.getTime())?iso:date.toLocaleString('ko-KR',{timeZone:'Asia/Seoul',month:'numeric',day:'numeric',hour:'numeric',minute:'2-digit'});};
/** The `/usage` line: how often the conversation was compacted and the last time. */
export function compactionUsageLine(entries:readonly NativeCompactionEntry[]):string{
 const totals=compactionTotals(entries),last=[...entries].reverse().find(entry=>entry.kind==='done');
 if(!totals.count)return '컨텍스트 압축: 아직 없음'+(totals.failed?' (실패 '+totals.failed+'회)':'')+' · `/compact`로 지금 압축합니다';
 const lastText=last&&last.kind==='done'?' · 마지막 '+ownerTime(last.at)+' ('+triggerName(last.record.trigger)+') '+compactionChange(last.record):'';
 return '컨텍스트 압축: '+totals.count+'회'+(totals.failed?' (실패 '+totals.failed+'회)':'')+lastText+' · 기록은 `/compact log`';
}
