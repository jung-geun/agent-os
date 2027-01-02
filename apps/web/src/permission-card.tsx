import {useEffect,useId,useRef,useState,type FormEvent,type ReactNode} from 'react';
import type {NativeQuestion,NativeQuestionCall} from '@agent-os/contracts/native-agent';
import {toolRuleScopeLabels,type PermissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {callSummary,impactLine,impactSummary} from '@agent-os/contracts/approval-summary';
import {answerText} from './agent-chat-model.ts';
import './permission-card.css';

/** What became of a card: waiting, its answer is on its way (`sending`), answered (what was chosen, by whom), or closed without one. */
export interface CardResult {state:'waiting'|'sending'|'answered'|'closed';answer?:string|undefined;by?:string|undefined;note?:string|undefined}
export interface CardVerdict {tone:'allow'|'refuse'|'closed'|'sending';text:string}
/** The one-line outcome of a settled card ("✅ 한 번 허용 (소유자)", "⛔ 거절", "⏹ 작업이 끝나 닫힘"); null while it waits. */
export function cardVerdict(choices:PermissionCardChoices,result:CardResult):CardVerdict|null{
 if(result.state==='waiting')return null;
 if(result.state==='sending')return {tone:'sending',text:'⏳ 답변 전달 중'};
 if(result.state==='closed')return {tone:'closed',text:(result.note?result.note.replace('더 이상 필요 없음','닫힘'):'⏹ 작업이 끝나 닫힘').slice(0,80)};
 const answer=(result.answer??'').trim(),by=' ('+(result.by??'소유자')+')';
 if(answer===choices.once.label||answer==='실행 허용')return {tone:'allow',text:'✅ 한 번 허용'+by};
 if(choices.always.some(choice=>answer===choice.label))return {tone:'allow',text:'✅ '+answer+by};
 if(choices.abort&&answer===choices.abort.label)return {tone:'refuse',text:'⛔ 중단'+by};
 if(!answer||answer===choices.refuse.label)return answer?{tone:'refuse',text:'⛔ 거절'+by}:{tone:'allow',text:'✅ 답변함'+by};
 return {tone:'refuse',text:'⛔ 거절: '+(answer.length>40?answer.slice(0,40)+'…':answer)+by};
}

/*
 * The tool confirmation card of a run (apps/control/src/native-safety.ts confirmQuestion) in the conversation: 한 번 허용, 항상 허용 ▾
 * (a small menu of the scopes the server offered: this conversation, this project, everywhere; the rule it adds is shown on the card)
 * and 거절, which can carry a reason for the agent, and 중단, which does not run the call and stops the whole run. The answer is the same
 * text a chat card sends ("답변: 항상 허용 · 전역").
 */
export function PermissionCard({question,choices,onAnswer,sending,error,uncertain=false,status,source,result}:{question:NativeQuestion;choices:PermissionCardChoices;onAnswer?:(text:string)=>void;sending:boolean;error:string;uncertain?:boolean;status?:string;/** The card's state as data (see CardResult): a settled one folds to a line. */result?:CardResult;/** Where the card comes from (conversation, sub-agent, run), one small line on top. */source?:string}){
 const [menu,setMenu]=useState(false),[reasoning,setReasoning]=useState(false),[reason,setReason]=useState('');
 const open=onAnswer!==undefined&&!sending,base=useId(),menuRef=useRef<HTMLDivElement>(null);
 // Answered or closed (status says which, onAnswer gone): no buttons any more, only what became of it.
 const settled=onAnswer===undefined&&status!==undefined;
 const verdict=result&&onAnswer===undefined?cardVerdict(choices,result):null;
 const send=(label:string,other='')=>{if(open)onAnswer?.(answerText(question,label?[label]:[],other));};
 useEffect(()=>{
  if(!menu)return;
  const close=(event:MouseEvent|KeyboardEvent)=>{if(event instanceof KeyboardEvent?event.key==='Escape':!menuRef.current?.contains(event.target as Node))setMenu(false);};
  document.addEventListener('mousedown',close);document.addEventListener('keydown',close);
  return ()=>{document.removeEventListener('mousedown',close);document.removeEventListener('keydown',close);};
 },[menu]);
 function refuseWithReason(event:FormEvent){event.preventDefault();if(reason.trim())send('',reason.trim());}
 const text=question.question.replace(/^\[안전 확인 [0-9a-f]{6}\]\s*/,'');
 // Answered or closed: one line (what was chosen, by whom), the tool, the original input and the rule behind "펼치기", read only.
 if(verdict)return <details className="perm-card perm-card-done" data-tone={verdict.tone}>
  <summary><span aria-hidden="true">🛡️</span> <span className="perm-card-done-tool">{question.call?.tool??'도구'} 확인</span><span className="perm-card-done-verdict">{verdict.text}</span><span className="perm-card-done-more"><span className="perm-card-when-closed">펼치기 ▸</span><span className="perm-card-when-open">접기 ▾</span></span></summary>
  <div className="perm-card-done-body">
   {source&&<small className="perm-card-source" title={source}>📍 {source}</small>}
   <p className="perm-card-done-question">{text}</p>
   {question.call&&<CallBlock call={question.call}/>}
   {choices.rules&&<p className="perm-card-rule">항상 허용 규칙 <code>{choices.rules}</code></p>}
   {status&&<p className="chat-ask-live" role="status">{status}</p>}
  </div>
 </details>;
 return <form className="chat-ask perm-card" data-open={onAnswer!==undefined||undefined} onSubmit={refuseWithReason}>
  <fieldset disabled={!open}>
   {source&&<small className="perm-card-source" title={source}>📍 {source}</small>}
   <legend><span className="chat-ask-kind">도구 실행 확인<span className="chat-sr">: </span></span>{text}</legend>
   {question.call&&<CallBlock call={question.call}/>}
   {status&&<p className="chat-ask-live" role="status">{status}</p>}
   {choices.rules&&<p className="perm-card-rule">항상 허용 규칙 <code>{choices.rules}</code></p>}
   {!settled&&<div className="perm-card-actions">
    <button type="button" className="perm-card-once" onClick={()=>send(choices.once.label)}>한 번 허용</button>
    {choices.always.length>0&&<div className="perm-card-always" ref={menuRef}>
     <button type="button" aria-haspopup="menu" aria-expanded={menu} aria-controls={base+'menu'} onClick={()=>setMenu(value=>!value)}>항상 허용 <span aria-hidden="true">▾</span></button>
     {menu&&<ul id={base+'menu'} role="menu" aria-label="항상 허용 범위" className="perm-card-menu">
      {choices.always.map(item=><li key={item.scope} role="none"><button type="button" role="menuitem" onClick={()=>{setMenu(false);send(item.label);}}>
       <strong>{toolRuleScopeLabels[item.scope]}</strong><small>{item.scope==='session'?'이 대화와 하위 에이전트':item.scope==='project'?'이 프로젝트의 대화':'모든 대화'}</small>
      </button></li>)}
     </ul>}
    </div>}
    <button type="button" className="perm-card-refuse" onClick={()=>send(choices.refuse.label)}>거절</button>
    {question.allowOther&&<button type="button" className="perm-card-reason-toggle" aria-expanded={reasoning} onClick={()=>setReasoning(value=>!value)}>이유 적고 거절</button>}
    {choices.abort&&<button type="button" className="perm-card-abort" title={choices.abort.description} onClick={()=>send(choices.abort!.label)}>중단</button>}
   </div>}
   {reasoning&&open&&<div className="chat-ask-answer">
    <input type="text" maxLength={500} value={reason} onChange={event=>setReason(event.target.value)} aria-label="거절 이유"
     onKeyDown={event=>{if(event.key==='Enter'&&event.nativeEvent.isComposing)event.preventDefault();}} placeholder={question.placeholder??'거절 이유 (에이전트에게 전달)'}/>
    <button type="submit" disabled={!reason.trim()}>거절 보내기</button>
   </div>}
   {sending&&<p className="chat-muted chat-ask-note" role="status">답변을 보내는 중…</p>}
   {error&&<p className="chat-error" role="alert">{error}{uncertain&&' 전달 여부를 확인하지 못했습니다. 같은 답을 다시 보내면 같은 요청으로 처리되어 두 번 전달되지 않습니다.'}</p>}
  </fieldset>
 </form>;
}

/**
 * The call a card asks about (NativeQuestion.call): the tool's name and its input as sent, whole, in a scrolling code block (lines as
 * they are; a long one scrolls sideways, a tall one inside its box) with a copy button, and notes when secrets were hidden or the
 * middle of a very long input left out.
 */
export function CallBlock({call}:{call:NativeQuestionCall}){
 const [copied,setCopied]=useState(false);
 const {command,settings}=callSummary(call),impact=impactLine(call.impact),why=impactSummary(call.impact)?.why;
 const copy=()=>{void navigator.clipboard?.writeText(call.input).then(()=>setCopied(true),()=>undefined);};
 return <div className="perm-card-call">
  <p className="perm-card-tool"><span>도구: <code>{call.tool}</code>{settings.map(item=><small key={item}> · {item}</small>)}</span><button type="button" className="perm-card-copy" onClick={copy}>{copied?'복사됨':'복사'}</button></p>
  <pre className="perm-card-input" tabIndex={0} aria-label={call.tool+' 입력 원문'}>{command}</pre>
  {impact&&<details className="perm-card-impact"><summary><span aria-hidden="true">⚠️</span> <span>{why&&<code>{why}</code>} {impact}</span></summary><pre className="perm-card-input" tabIndex={0} aria-label="서버 확인 삭제 영향">{call.impact}</pre></details>}
  {call.redacted&&<p className="perm-card-note">🔒 비밀값으로 보이는 부분은 [가림]으로 바꿔 보여 줍니다 (실행은 원래 값으로).</p>}
  {call.truncated&&<p className="perm-card-note">✂️ 입력이 너무 길어 가운데를 생략해 보여 줍니다.</p>}
 </div>;
}

/**
 * Settled cards that stay under the run (no tool row of theirs to sit at): one line per card, and after the run ended several of
 * them behind one "🛡️ 확인 카드 N개 (허용 n · 거절 m)" line. `cards` are the rendered settled cards, `verdicts` their outcomes.
 */
export function SettledCards({verdicts,ended,children}:{verdicts:readonly CardVerdict[];ended:boolean;children:ReactNode}){
 if(!ended||verdicts.length<2)return <>{children}</>;
 const allow=verdicts.filter(item=>item.tone==='allow').length,refuse=verdicts.filter(item=>item.tone==='refuse').length,closed=verdicts.length-allow-refuse;
 return <details className="perm-card-bundle">
  <summary><span aria-hidden="true">🛡️</span> 확인 카드 {verdicts.length}개 <small>(허용 {allow} · 거절 {refuse}{closed>0&&' · 닫힘 '+closed})</small><span className="perm-card-done-more"><span className="perm-card-when-closed">펼치기 ▸</span><span className="perm-card-when-open">접기 ▾</span></span></summary>
  <div className="perm-card-bundle-body">{children}</div>
 </details>;
}
