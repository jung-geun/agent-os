import type {NativeQueuedQuestion} from '@agent-os/contracts/native-agent';
import {permissionChoice} from '@agent-os/contracts/tool-permissions';

/** What a queue row asks for, as a badge. */
export const kindLabels:Record<NativeQueuedQuestion['kind'],string>={question:'질문',card:'확인 카드',form:'설문·투표'};

/** The line a final answer ends with while questions wait (apps/control native-async.ts waitingLine): the web shows it as a link to the queue. */
export const waitingLineText=/^⏳ 답을 기다리는 질문 (\d+)개 — 웹 질문함이나 위 카드에서 답하세요$/;
export const waitingCount=(text:string):number|null=>{const found=waitingLineText.exec(text.trim());return found?Number(found[1]):null;};

/** One answer the owner is composing for a row: chosen option labels, free text, and a survey's values. */
export interface Draft {chosen:readonly string[];other:string;values:readonly string[]}
export const emptyDraft:Draft={chosen:[],other:'',values:[]};

/** The answer text of a draft, or '' when nothing is entered (what the API takes as `answer`). */
export function draftAnswer(item:NativeQueuedQuestion,draft:Draft):string{
 const question=item.question;
 if(question.kind==='text')return draft.other.trim();
 const labels=(question.options??[]).map(option=>option.label).filter(label=>draft.chosen.includes(label));
 return [...labels,...question.allowOther&&draft.other.trim()?[draft.other.trim()]:[]].join(', ');
}
/** Whether the draft is complete enough to send: a survey needs a value per field. */
export function draftReady(item:NativeQueuedQuestion,draft:Draft):boolean{
 if(item.kind==='card')return false;
 if(item.question.kind==='survey')return (item.question.fields??[]).every((_field,index)=>(draft.values[index]??'').trim().length>0);
 return draftAnswer(item,draft).length>0;
}
/** The API item for a draft. */
export function draftItem(item:NativeQueuedQuestion,draft:Draft){
 return item.question.kind==='survey'?{askId:item.askId,values:(item.question.fields??[]).map((_field,index)=>(draft.values[index]??'').trim())}:{askId:item.askId,answer:draftAnswer(item,draft)};
}
/**
 * "같은 답 보내기": the same text to every selected row it fits: a text question takes any text, a choice question only an option
 * label (or any text when it allows another answer). Cards and surveys never.
 */
export function sameAnswerFits(item:NativeQueuedQuestion,text:string):boolean{
 const value=text.trim();
 if(!value||item.kind==='card')return false;
 const question=item.question;
 if(question.kind==='survey')return false;
 if(question.kind==='text')return true;
 if(question.allowOther)return true;
 return (question.options??[]).some(option=>option.label===value);
}
export const cardAnswers={once:permissionChoice.once,refuse:permissionChoice.refuse} as const;

/** The result line after a batch: how many went through and why the others did not. */
export function resultSummary(verb:string,results:readonly {ok:boolean;message?:string|undefined}[],skipped=0):string{
 const done=results.filter(item=>item.ok).length,failed=results.filter(item=>!item.ok);
 const reasons=[...new Set(failed.map(item=>item.message).filter((text):text is string=>!!text))].slice(0,2);
 return verb+' '+done+'개'+(failed.length?' · 실패 '+failed.length+'개'+(reasons.length?' ('+reasons.join(' / ')+')':''):'')+(skipped?' · 건너뜀 '+skipped+'개(이 답이 맞지 않음)':'');
}
