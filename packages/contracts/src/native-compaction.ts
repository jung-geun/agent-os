import {z} from 'zod';

/**
 * Context compaction records. `run.compacted` is journaled every time the older part of a conversation is replaced by a summary,
 * automatically (the context passed its share of the window) or because the owner asked with `/compact`; `run.compaction_failed`
 * when a summary was due or asked for but could not be made. Every field but the first four of a record is optional, so records
 * written before these fields existed still read, and a malformed field is left out instead of dropping the record.
 */
const count=z.number().int().nonnegative();
const optional=<T extends z.ZodType>(schema:T)=>schema.optional().catch(undefined);
export const NativeCompactionTrigger=z.enum(['auto','manual']);
export type NativeCompactionTrigger=z.infer<typeof NativeCompactionTrigger>;
/** Characters of the summary kept in the record as its excerpt. */
export const compactionExcerptLength=300;

export const NativeCompactionRecord=z.object({
 /** Conversation messages that became the summary; context tokens (estimated) before and after; the model's window. */
 summarizedMessages:count,contextBefore:count,contextAfter:count,contextWindow:count,
 trigger:optional(NativeCompactionTrigger),
 /** When it happened (ISO). */
 at:optional(z.string().max(40)),
 /** How much smaller the context became, and how full the window was before and after, in percent. */
 savedPercent:optional(z.number().min(0).max(100)),windowBefore:optional(z.number().min(0)),windowAfter:optional(z.number().min(0)),
 /** Messages the model was sent before and after (the summary counts as one). */
 messagesBefore:optional(count),messagesAfter:optional(count),
 /** The summary's length in characters and estimated tokens, and its first characters. */
 summaryChars:optional(count),summaryTokens:optional(count),summaryExcerpt:optional(z.string().max(compactionExcerptLength+10)),
 /** What the owner asked the summary to keep (`/compact <focus>`). */
 focus:optional(z.string().max(500)),
 method:optional(z.literal('local')),
 /** The model that wrote the summary, and what its request took: tokens, API-equivalent cost in USD, time. */
 model:optional(z.string().max(256)),modelName:optional(z.string().max(256)),
 inputTokens:optional(count),outputTokens:optional(count),cacheReadTokens:optional(count),cost:optional(z.number().nonnegative()),durationMs:optional(count),
});
export type NativeCompactionRecord=z.infer<typeof NativeCompactionRecord>;

export const NativeCompactionFailure=z.object({
 reason:z.string().max(600),
 trigger:optional(NativeCompactionTrigger),at:optional(z.string().max(40)),
 contextBefore:optional(count),contextWindow:optional(count),
 focus:optional(z.string().max(500)),
 model:optional(z.string().max(256)),modelName:optional(z.string().max(256)),durationMs:optional(count),
});
export type NativeCompactionFailure=z.infer<typeof NativeCompactionFailure>;

/** `/compact log` (or history): the compaction record of the conversation, answered beside it. Anything else is a focus for the summary. */
export const isCompactLog=(args:string)=>/^(log|logs|history|기록|내역)$/i.test(args.trim());

/** "850", "9.5k", "142k", "1.2M": a token count at a glance. */
export function shortTokens(value:number):string{
 if(!Number.isFinite(value)||value<1000)return String(Math.max(0,Math.round(value||0)));
 if(value<10_000)return (Math.round(value/100)/10).toString().replace(/\.0$/,'')+'k';
 if(value<1_000_000)return Math.round(value/1000)+'k';
 return (Math.round(value/100_000)/10).toString().replace(/\.0$/,'')+'M';
}
/** How much smaller the context became, in whole percent. */
export function compactionSaved(record:Pick<NativeCompactionRecord,'contextBefore'|'contextAfter'|'savedPercent'>):number{
 if(record.savedPercent!==undefined)return Math.round(record.savedPercent);
 return record.contextBefore>0?Math.max(0,Math.round((record.contextBefore-record.contextAfter)/record.contextBefore*100)):0;
}
export const triggerName=(trigger:NativeCompactionTrigger|undefined)=>trigger==='manual'?'수동':'자동';
/** "3.1초", "850ms", "1분 4초". */
export function shortDuration(ms:number|undefined):string{
 if(ms===undefined||!Number.isFinite(ms))return '';
 if(ms<1000)return Math.round(ms)+'ms';
 if(ms<60_000)return (Math.round(ms/100)/10).toString()+'초';
 return Math.floor(ms/60_000)+'분 '+Math.round(ms%60_000/1000)+'초';
}
/** "$0.0123", "$1.20": API-equivalent cost; '' when unknown or zero. */
export function shortCost(cost:number|undefined):string{
 if(cost===undefined||!(cost>0))return '';
 return '$'+(cost<0.01?cost.toFixed(4):cost.toFixed(2));
}
/** "142k → 38k 토큰 (−73%)". */
export const compactionChange=(record:NativeCompactionRecord)=>shortTokens(record.contextBefore)+' → '+shortTokens(record.contextAfter)+' 토큰 (−'+compactionSaved(record)+'%)';
const modelLabel=(record:{model?:string|undefined;modelName?:string|undefined})=>record.modelName||record.model||'';

/** What `/compact` answers: "압축 완료 · 142k → 38k 토큰 (−73%) · 메시지 84개 요약 · 요약 모델 Haiku 5.5 · 3.1초". */
export function compactionResultText(record:NativeCompactionRecord):string{
 const model=modelLabel(record);
 return ['압축 완료',compactionChange(record),'메시지 '+record.summarizedMessages+'개 요약',model&&'요약 모델 '+model,shortDuration(record.durationMs)].filter(Boolean).join(' · ');
}
/** The conversation's notice: "🗜 컨텍스트 압축 (자동) · 142k → 38k 토큰 (−73%) · 메시지 84개 요약" (the caller adds the time). */
export function compactionNotice(record:NativeCompactionRecord):string{
 return '🗜 컨텍스트 압축 ('+triggerName(record.trigger)+') · '+compactionChange(record)+' · 메시지 '+record.summarizedMessages+'개 요약'+(record.method==='local'?' · 로컬 요약(일부 생략)':'');
}
/** One line for a live view (Discord): "🗜 컨텍스트 압축 · 142k→38k (−73%)". */
export function compactionLiveLine(record:NativeCompactionRecord):string{
 return '🗜 컨텍스트 압축'+(record.trigger==='manual'?' (수동)':'')+' · '+shortTokens(record.contextBefore)+'→'+shortTokens(record.contextAfter)+' (−'+compactionSaved(record)+'%)'+(record.method==='local'?' · 로컬 요약(일부 생략)':'');
}
/** "🗜 컨텍스트 압축 실패 (자동) · 요약 요청이 실패했습니다". */
export function compactionFailureNotice(failure:NativeCompactionFailure):string{
 return '🗜 컨텍스트 압축 실패 ('+triggerName(failure.trigger)+') · '+failure.reason;
}
/** The model, time and cost of the summary request: "Haiku 5.5 · 3.1초 · 입력 12k · 출력 1.2k · $0.0123". */
export function compactionCostLine(record:NativeCompactionRecord):string{
 return [record.method==='local'?'로컬 요약(일부 생략)':modelLabel(record),shortDuration(record.durationMs),record.inputTokens!==undefined&&'입력 '+shortTokens(record.inputTokens+(record.cacheReadTokens??0)),record.outputTokens!==undefined&&'출력 '+shortTokens(record.outputTokens),shortCost(record.cost)].filter(Boolean).join(' · ');
}

/** One journaled compaction or failed attempt, as `/compact log`, `/usage` and exports read it. */
export type NativeCompactionEntry={kind:'done';at:string;record:NativeCompactionRecord}|{kind:'failed';at:string;failure:NativeCompactionFailure};
/** Reads a journaled event into an entry; null for anything else or a malformed payload. */
export function compactionEntry(type:string,payload:unknown,at:string):NativeCompactionEntry|null{
 if(type==='run.compacted'){const record=NativeCompactionRecord.safeParse(payload);return record.success?{kind:'done',at:record.data.at??at,record:record.data}:null;}
 if(type==='run.compaction_failed'){const failure=NativeCompactionFailure.safeParse(payload);return failure.success?{kind:'failed',at:failure.data.at??at,failure:failure.data}:null;}
 return null;
}
export interface CompactionTotals {count:number;failed:number;auto:number;manual:number;savedTokens:number;summarizedMessages:number;summaryTokens:number;durationMs:number;cost:number}
export function compactionTotals(entries:readonly NativeCompactionEntry[]):CompactionTotals{
 const totals:CompactionTotals={count:0,failed:0,auto:0,manual:0,savedTokens:0,summarizedMessages:0,summaryTokens:0,durationMs:0,cost:0};
 for(const entry of entries){
  if(entry.kind==='failed'){totals.failed++;continue;}
  const {record}=entry;
  totals.count++;
  if(record.trigger==='manual')totals.manual++;else totals.auto++;
  totals.savedTokens+=Math.max(0,record.contextBefore-record.contextAfter);
  totals.summarizedMessages+=record.summarizedMessages;
  totals.summaryTokens+=(record.inputTokens??0)+(record.cacheReadTokens??0)+(record.outputTokens??0);
  totals.durationMs+=record.durationMs??0;
  totals.cost+=record.cost??0;
 }
 return totals;
}
/**
 * The `/compact log` answer: the newest `limit` entries (time, auto/manual, before → after, saved, messages, model, time, cost)
 * and the totals. `when` formats a time for the reader (the server uses the owner's time zone).
 */
export function compactionLogText(entries:readonly NativeCompactionEntry[],when:(iso:string)=>string,limit=20):string{
 if(!entries.length)return '**컨텍스트 압축 기록**\n이 대화에서는 아직 압축하지 않았습니다. 컨텍스트가 모델 창의 45%를 넘으면 자동으로 압축되고, `/compact`로 지금 압축할 수 있습니다.';
 const shown=entries.slice(-limit),totals=compactionTotals(entries);
 const lines=shown.map(entry=>{
  if(entry.kind==='failed'){const {failure}=entry;return '- '+when(entry.at)+' · '+triggerName(failure.trigger)+' · ❌ 실패: '+failure.reason+(modelLabel(failure)?' · '+modelLabel(failure):'');}
  const {record}=entry;
  return '- '+when(entry.at)+' · '+triggerName(record.trigger)+' · '+shortTokens(record.contextBefore)+' → '+shortTokens(record.contextAfter)+' (−'+compactionSaved(record)+'%) · 메시지 '+record.summarizedMessages+'개'+(compactionCostLine(record)?' · '+compactionCostLine(record):'');
 });
 const head='**컨텍스트 압축 기록** — '+totals.count+'회 (자동 '+totals.auto+' · 수동 '+totals.manual+')'+(totals.failed?' · 실패 '+totals.failed+'회':'');
 const sum='합계: 줄인 컨텍스트 '+shortTokens(totals.savedTokens)+' 토큰 · 요약한 메시지 '+totals.summarizedMessages+'개 · 요약 요청 '+shortTokens(totals.summaryTokens)+' 토큰'+(totals.durationMs?' · '+shortDuration(totals.durationMs):'')+(shortCost(totals.cost)?' · '+shortCost(totals.cost):'');
 return [head,...entries.length>shown.length?['(최근 '+shown.length+'건만 표시)']:[],...lines,'',sum].join('\n');
}
