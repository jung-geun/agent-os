import {compactionChange,compactionCostLine,triggerName} from '@agent-os/contracts/native-compaction';
import type {CompactionStep} from './task-console-model.ts';
import './agent-chat-compaction.css';

/** "오후 3:12": when it happened, on the reader's clock. */
const clock=(iso:string)=>{const date=new Date(iso);return Number.isNaN(date.getTime())?'':date.toLocaleTimeString('ko-KR',{hour:'numeric',minute:'2-digit'});};
const windowShare=(value:number|undefined)=>value===undefined?'':Math.round(value)+'%';

/**
 * A context compaction where it happened in the conversation: "🗜 컨텍스트 압축 (자동) · 142k → 38k 토큰 (−73%) · 메시지 84개 요약 ·
 * 오후 3:12", with the summary's first lines, the summary model and what it cost behind "요약 보기". A failed attempt says why.
 */
export function CompactionNotice({step}:{step:CompactionStep}){
 const time=clock(step.at);
 if(step.failure){
  const {failure}=step;
  return <div className="chat-compaction" data-failed="true" role="note">
   <p className="chat-compaction-line">
    <span><span aria-hidden="true">🗜 </span><strong>컨텍스트 압축 실패 ({triggerName(failure.trigger)})</strong></span>
    <span className="chat-compaction-reason">{failure.reason}</span>
    {time&&<time dateTime={step.at}>{time}</time>}
   </p>
  </div>;
 }
 const record=step.record;
 if(!record)return null;
 const cost=compactionCostLine(record),excerpt=record.summaryExcerpt;
 const shares=record.windowBefore!==undefined&&record.windowAfter!==undefined?'모델 창 '+windowShare(record.windowBefore)+' → '+windowShare(record.windowAfter):'';
 const messages=record.messagesBefore!==undefined&&record.messagesAfter!==undefined?'보내는 메시지 '+record.messagesBefore+'개 → '+record.messagesAfter+'개':'';
 const details=[shares,messages,record.summaryChars!==undefined?'요약 '+record.summaryChars.toLocaleString('ko-KR')+'자':''].filter(Boolean).join(' · ');
 return <div className="chat-compaction" role="note">
  <p className="chat-compaction-line">
   <span><span aria-hidden="true">🗜 </span><strong>컨텍스트 압축 ({triggerName(record.trigger)})</strong></span>
   <span>{compactionChange(record)}</span>
   <span>메시지 {record.summarizedMessages}개 요약</span>
   {record.method==='local'&&<span>로컬 요약 · 일부 세부 내용 생략</span>}
   {time&&<time dateTime={step.at}>{time}</time>}
  </p>
  {(excerpt||cost||details)&&<details className="chat-compaction-more">
   <summary>요약 보기</summary>
   {record.focus&&<p className="chat-compaction-meta">요청한 초점: {record.focus}</p>}
   {excerpt&&<blockquote>{excerpt}</blockquote>}
   {cost&&record.method!=='local'&&<p className="chat-compaction-meta">요약 모델 {cost}</p>}
   {details&&<p className="chat-compaction-meta">{details}</p>}
  </details>}
 </div>;
}
