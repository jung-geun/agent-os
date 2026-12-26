import {Link} from 'react-router';
import {catalogueSettingsPath} from './settings-tabs.ts';
import {AutomationApprovalCard} from './automation-approval-card.tsx';
import {ExternalReplyCard,ReplyStretchLine,ReplySummary} from './agent-chat-replies.tsx';
import {Fragment,useId,useMemo,useState,type FormEvent,type ReactNode} from 'react';
import {nativeTerminalStates,type NativeAttachment,type NativeQuestion,type NativeTodo,type NativeRole,type NativeRun} from '@agent-os/contracts/native-agent';
import {Pictures} from './agent-chat-attachments.tsx';
import {OwnerText,SpokenAnswer} from './agent-chat-voice.tsx';
import type {AsyncAskView,RunView,ToolStep} from './task-console-model.ts';
import {answerText,audienceNote,surveyAnswerText,attemptLabel,chatItems,collectSources,isLiveState,runStopped,runTodos,formatElapsed,sourceCount,threadState,todoStatus,toolLabel,workSummary,type Block,type Inline,type WorkStep} from './agent-chat-model.ts';
import {thinkingTail,toolIcons,toolOutcome} from '@agent-os/contracts/native-activity';
import {ThinkingBlock,useShowThinking} from './agent-chat-thinking.tsx';
import {spawnPlacement,subAgentTitle,taskStats} from './agent-chat-tasks.ts';
import {AgentRow,JobRow,LiveMeter,WakeNotice,type WorkTarget} from './agent-chat-work.tsx';
import {parseMarkdown} from './agent-chat-model.ts';
import {WaitingLine} from './agent-chat-questions.tsx';
import {waitingCount} from './agent-chat-questions-model.ts';
import {formatTime} from './agent-ui.tsx';
import {ArtifactCard} from './studio-card.tsx';
import {CompactionNotice} from './agent-chat-compaction.tsx';
import {ResumeControl} from './agent-chat-resume.tsx';
import {WorktreeLine} from './agent-chat-worktree.tsx';
import {BackgroundLine,BackgroundPill,type BackgroundView} from './agent-chat-background.tsx';
import './agent-chat-failover.css';
import {answeredCardTail,permissionCardChoices} from '@agent-os/contracts/tool-permissions';
import {PermissionCard,SettledCards,cardVerdict,type CardResult,type CardVerdict} from './permission-card.tsx';

// A sub-agent may search, code, analyse or anything else: the web never names it after its internal role.
export const roleNames:Record<NativeRole,string>={main:'에이전트',coding:'하위 에이전트',task:'하위 에이전트'};
const avatarLetters:Record<'owner'|'main',string>={owner:'나',main:'A'};
const subAgent=(who:NativeRole|'owner')=>who!=='owner'&&who!=='main';
const pretty=(value:unknown)=>typeof value==='string'?value:JSON.stringify(value,null,2)??'';

export function Inlines({items}:{items:Inline[]}):ReactNode{
 return items.map((item,index)=>{
  switch(item.type){
   case 'text':return <Fragment key={index}>{item.text}</Fragment>;
   case 'code':return <code key={index}>{item.text}</code>;
   case 'strong':return <strong key={index}><Inlines items={item.children}/></strong>;
   case 'em':return <em key={index}><Inlines items={item.children}/></em>;
   case 'link':return <a key={index} href={item.href} target="_blank" rel="noopener noreferrer">{item.text}</a>;
  }
 });
}
function BlockView({block}:{block:Block}){
 switch(block.type){
  case 'paragraph':return <p><Inlines items={block.inline}/></p>;
  case 'heading':{const Tag=(['h3','h3','h4','h5'] as const)[block.level-1]!;return <Tag><Inlines items={block.inline}/></Tag>;}
  case 'list':{const Tag=block.ordered?'ol':'ul';return <Tag>{block.items.map((item,index)=><li key={index}><Inlines items={item}/></li>)}</Tag>;}
  case 'quote':return <blockquote><Inlines items={block.inline}/></blockquote>;
  case 'code':return <pre className="chat-code"><code>{block.text}</code></pre>;
  case 'rule':return <hr/>;
  case 'table':return <div className="chat-table-wrap" tabIndex={0} role="region" aria-label="표"><table className="chat-table">
   <thead><tr>{block.header.map((cell,index)=><th key={index} scope="col" style={{textAlign:block.align[index]??undefined}}><Inlines items={cell}/></th>)}</tr></thead>
   <tbody>{block.rows.map((row,r)=><tr key={r}>{row.map((cell,index)=><td key={index} style={{textAlign:block.align[index]??undefined}}><Inlines items={cell}/></td>)}</tr>)}</tbody>
  </table></div>;
 }
}
/** Model output as formatted text. Only plain elements are produced; nothing from the model is ever HTML. */
export function Markdown({text}:{text:string}){
 // The line a final answer ends with while questions wait is a link to the question queue (the channels show it as one plain line).
 return <div className="chat-markdown">{parseMarkdown(text).map((block,index)=>{
  const waiting=block.type==='paragraph'?waitingCount(block.inline.map(item=>item.type==='text'?item.text:'').join('')):null;
  return waiting!==null?<WaitingLine key={index} count={waiting}/>:<BlockView key={index} block={block}/>;
 })}</div>;
}

/** `name` (a Discord sender) puts its first letter in place of the default one. */
/** A sub-agent (any role) shares one neutral robot mark. */
export function Avatar({who,name}:{who:NativeRole|'owner';name?:string|null}){
 if(subAgent(who))return <span className="chat-avatar" data-who="sub" aria-hidden="true"><svg viewBox="0 0 20 20" width="60%" height="60%"><path d="M10 2.5v2.5M5.5 6.5h9a2 2 0 0 1 2 2v5.5a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2V8.5a2 2 0 0 1 2-2zM1.5 10v2.5M18.5 10v2.5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"/><circle cx="7.6" cy="10.8" r="1.25" fill="currentColor"/><circle cx="12.4" cy="10.8" r="1.25" fill="currentColor"/></svg></span>;
 const letter=avatarLetters[who as 'owner'|'main'];
 return <span className="chat-avatar" data-who={who} aria-hidden="true">{name?Array.from(name.trim())[0]?.toUpperCase()??letter:letter}</span>;
}
export function StatePill({state}:{state:NativeRun['state']|null}){
 const {label,tone}=threadState(state);
 return <span className="chat-pill" data-tone={tone}>{tone==='live'&&<i className="chat-dot"/>}{label}</span>;
}

/** The instruction a run started from: the owner's for a main run, the parent agent's for a sub-agent. */
export function OwnerMessage({run,from='owner'}:{run:NativeRun;from?:NativeRole|'owner'}){
 if(!run.prompt)return null;
 // AgentOS's own notice, or an automation's instruction: one line says why, never as words the owner typed.
 if(run.wake)return <WakeNotice wake={run.wake} text={run.prompt} at={run.createdAt}/>;
 return <article className="chat-message">
  <Avatar who={from} name={from==='owner'?run.sender:null}/>
  <div className="chat-message-body">
   <header><strong>{from==='owner'?run.sender??'소유자':roleNames[from]}</strong>{from==='owner'&&run.sender&&<small className="chat-channel-tag">Discord</small>}<time dateTime={run.createdAt}>{formatTime(run.createdAt)}</time></header>
   {/* Voice messages show their player and transcript (agent-chat-voice.tsx); the rest are pictures and files. */}
   <OwnerText prompt={run.prompt} attachments={from==='owner'?run.attachments:undefined}/>
   <Pictures items={run.attachments?.filter(item=>from!=='owner'||!item.mimeType.startsWith('audio/'))}/>
  </div>
 </article>;
}

// Pictures and files sent with a message: see agent-chat-attachments.tsx.
export {Pictures};

/** A command's input as typed (`$ npm test`, then any other fields); any other tool's input as pretty JSON. */
function inputText(step:ToolStep){
 const input=typeof step.input==='object'&&step.input!==null?step.input as Record<string,unknown>:null;
 if(step.name!=='exec'||typeof input?.command!=='string')return pretty(step.input);
 const {command,...rest}=input;
 return '$ '+command+(Object.keys(rest).length?'\n\n'+pretty(rest):'');
}
/**
 * One tool call: its icon, name and key argument, how long it has run (live) or took, and a command's exit status. Opened (click or
 * Enter) it shows the whole input and the result; a failed call is highlighted and open from the start.
 */
/** The confirmation card of a tool call, at its row: a badge on the row and the card itself (open while it waits, a line once settled). */
export interface RowCard {badge:string;tone:CardVerdict['tone']|'waiting';waiting:boolean;card:ReactNode}
export function ToolRow({step,nowMs,childTitle,below,card}:{step:ToolStep;nowMs:number;childTitle?:(runId:string)=>string|undefined;/** The sub-agent this call started (spawn_agent): its small card sits right under the call. */below?:ReactNode;card?:RowCard|undefined}){
 const [open,setOpen]=useState(step.state==='failed'),{verb,detail}=toolLabel(step,childTitle?{childTitle}:{}),more=useId();
 const started=step.startedAt?Date.parse(step.startedAt):Number.NaN;
 const time=step.state==='running'?'실행 중'+(Number.isFinite(started)?' · '+formatElapsed(started,Math.max(started,nowMs)):''):step.durationMs!=null?formatElapsed(0,step.durationMs):step.state==='failed'?'실패':'완료';
 const status=!step.source&&step.name==='exec'&&step.state!=='running'?toolOutcome('exec',step.summary,false,step.exitCode):'';
 return <li className="chat-tool" data-state={step.state}>
  <button type="button" aria-expanded={open} aria-controls={open?more:undefined} onClick={()=>setOpen(value=>!value)}>
   <i className="chat-tool-mark" aria-hidden="true"/>
   <span className="chat-tool-icon" aria-hidden="true">{toolIcons[step.name]??'🔧'}</span>
   <strong>{verb}</strong>
   {detail&&<span className="chat-tool-detail">{detail}</span>}
   {step.state==='failed'&&<span className="chat-tool-failed">실패</span>}
   {card&&<span className="chat-tool-confirm" data-tone={card.tone}>{card.badge}</span>}
   <small>{step.source==='antigravity-cli'?'Antigravity CLI · ':''}{time}{status&&' · '+status}</small>
  </button>
  {step.hook&&<p className="chat-tool-hook" title={step.hook}>🪝 {step.hook}</p>}
  {below}
  {open&&<div className="chat-tool-more" id={more}>
   {step.input!==undefined&&<><span className="chat-tool-label">입력</span><pre tabIndex={0} aria-label={verb+' 입력'}>{inputText(step)}</pre></>}
   {step.state!=='running'&&<><span className="chat-tool-label">{step.state==='failed'?'오류':'결과'}</span><pre tabIndex={0} aria-label={verb+(step.state==='failed'?' 오류':' 결과')}>{step.summary||'(출력 없음)'}</pre></>}
  </div>}
  {card&&<div className="chat-tool-card">{card.card}</div>}
 </li>;
}

/**
 * Consecutive tool calls and the reasoning between them (the 작업 내역 timeline). Open while the run works so it can be followed;
 * folded once the run is over, unless something failed. `latestThinking` is the run's newest reasoning: open while the run works.
 */
function WorkGroup({steps:all,live,nowMs,childTitle,latestThinking,childCard,cards}:{steps:WorkStep[];live:boolean;nowMs:number;childTitle?:(runId:string)=>string|undefined;latestThinking?:string|undefined;childCard?:(stepId:string)=>ReactNode;cards?:ReadonlyMap<string,RowCard>}){
 const showThinking=useShowThinking(),steps=showThinking?all:all.filter(step=>step.kind==='tool');
 const [choice,setChoice]=useState<boolean>(),failed=steps.some(step=>step.kind==='tool'&&step.state==='failed'),cardCount=steps.filter(step=>step.kind==='tool'&&cards?.has(step.id)).length,waitingCard=steps.some(step=>step.kind==='tool'&&cards?.get(step.id)?.waiting===true),open=choice??(live||failed||waitingCard);
 if(!steps.length)return null;
 return <section className="chat-work" data-open={open}>
  <button type="button" className="chat-work-head" aria-expanded={open} onClick={()=>setChoice(!open)}>
   <span aria-hidden="true">{open?'▾':'▸'}</span>{live&&steps.some(step=>step.kind==='tool'?step.state==='running':step.live)&&<i className="chat-dot"/>}<strong>작업 내역</strong><small>{workSummary(steps)}</small>{cardCount>0&&<small className="chat-work-cards" title="이 작업의 도구 실행 확인 카드">🛡️ 확인 {cardCount}</small>}
  </button>
  {open&&<ol>{steps.map(step=>step.kind==='thinking'
   ?<ThinkingBlock key={step.id} step={step} expanded={live&&step.id===latestThinking}/>
   :<ToolRow key={step.id} step={step} nowMs={nowMs} card={cards?.get(step.id)} {...childTitle?{childTitle}:{}} {...childCard?{below:childCard(step.id)}:{}}/>)}</ol>}
 </section>;
}

const todoMarks={pending:'대기',in_progress:'진행 중',completed:'완료',stopped:'끝내지 못함'} as const;
/**
 * The agent's plan for this run, as it last wrote it, with a round mark per item: white waiting, orange in progress (it
 * turns while the run works), green done, red left open by a run that failed, was cancelled or was interrupted.
 */
export function TodoCard({todos,live,stopped,inline=false}:{todos:NativeTodo[];live:boolean;stopped:boolean;inline?:boolean}){
 const done=todos.filter(todo=>todo.status==='completed').length;
 // On a wide window the list lives in the corner (TodoDock); this one is for narrow windows.
 return <section className="chat-todos" data-inline={inline||undefined} aria-label="세션 TODO (이 실행의 할 일 목록)">
  <header><strong>세션 TODO</strong><small>{done}/{todos.length} 완료</small></header>
  <ol>{todos.map((todo,index)=>{
   const status=todoStatus(todo,stopped);
   return <li key={index} data-status={status} data-live={live||undefined}>
    <i className="chat-todo-mark" data-status={status} aria-hidden="true"/><span>{todo.content}</span><span className="chat-sr"> ({todoMarks[status]})</span>
   </li>;
  })}</ol>
 </section>;
}

/**
 * The same list for a wide window: a small pill under the title, right-aligned and in the flow, so it never covers the conversation.
 * Closed it says how many items are done and how many run; open it lists every item with its state in a panel over the page.
 * `stopped`: the run failed, was cancelled or was interrupted, so open items are shown as not finished.
 */
export function TodoDock({todos,live,stopped}:{todos:NativeTodo[];live:boolean;stopped:boolean}){
 const [open,setOpen]=useState(false),shown=todos.map(todo=>todoStatus(todo,stopped)),done=shown.filter(status=>status==='completed').length;
 const running=shown.filter(status=>status==='in_progress').length,left=shown.filter(status=>status==='stopped').length;
 const lead=running?'in_progress':left?'stopped':done===todos.length?'completed':'pending';
 return <details className="chat-todo-dock" open={open} onToggle={event=>setOpen(event.currentTarget.open)} data-live={live&&running>0||undefined}>
  <summary aria-label={`세션 TODO ${todos.length}개 중 ${done}개 완료${running?`, ${running}개 진행 중`:''}${left?`, ${left}개 끝내지 못함`:''}`}>
   <i className="chat-todo-mark" data-status={lead} aria-hidden="true"/>
   <strong>세션 TODO</strong><span className="chat-todo-count">{done}/{todos.length}</span>
   {running>0&&<span className="chat-todo-badge" data-status="in_progress">진행 중 {running}</span>}
   {left>0&&<span className="chat-todo-badge" data-status="stopped">끝내지 못함 {left}</span>}
   <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><path d="M3 4.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
  </summary>
  <div className="chat-todo-panel">
   <span className="chat-todo-bar" role="meter" aria-label="세션 TODO 진행" aria-valuemin={0} aria-valuemax={todos.length} aria-valuenow={done}><i style={{width:Math.round(done/todos.length*100)+'%'}}/></span>
   <ol>{todos.map((todo,index)=><li key={index} data-status={shown[index]}>
    <i className="chat-todo-mark" data-status={shown[index]} aria-hidden="true"/><span>{todo.content}</span><small>{todoMarks[shown[index]!]}</small>
   </li>)}</ol>
  </div>
 </details>;
}

const kindHints={text:'직접 입력',single:'하나 선택',multi:'여러 개 선택',poll:'투표',survey:'설문'} as const;
/**
 * A question the agent asked. While it waits (`onAnswer` given) the owner answers here: a click on a choice sends it at once,
 * ticked choices and typed answers go with the send button. Otherwise it stays as a record and the answer is the message below.
 * A poll is answered here as the owner's own vote (one choice, or several when it allows them), a survey with its small form;
 * the note says how chat channels collect them from several people.
 */
function QuestionCard({question,onAnswer,sending,error,uncertain=false,status,source,result,onClose,closing=false,closeError=''}:{result?:CardResult;question:NativeQuestion;onAnswer?:(text:string)=>void;sending:boolean;error:string;uncertain?:boolean;
 /** Closes the question without an answer (declined or ignored; the agent is told so): an open ask_user question of the conversation. */onClose?:()=>void;closing?:boolean;closeError?:string;/** A question asked while the run went on (ask_user, waiting in its call or with wait:false): where it stands ("작업은 계속됩니다", "답변함 · 작업에 전달됨"). */status?:string;/** Where a confirmation card comes from (conversation, sub-agent, run). */source?:string}){
 const [chosen,setChosen]=useState<string[]>([]),[other,setOther]=useState(''),[fields,setFields]=useState<string[]>([]),base=useId();
 // A tool confirmation card (한 번 허용 / 항상 허용 ▾ / 거절) has its own layout (permission-card.tsx).
 const permission=permissionCardChoices(question);
 if(permission)return <PermissionCard question={question} choices={permission} sending={sending} error={error} uncertain={uncertain} {...onAnswer?{onAnswer}:{}} {...status!==undefined?{status}:{}} {...result?{result}:{}} {...source?{source}:{}}/>;
 const kind=question.kind==='poll'?question.multiple?'multi':'single':question.kind;
 const options=question.options??[],open=onAnswer!==undefined&&!sending,typed=kind==='text'||question.allowOther===true;
 const survey=question.fields??[],note=audienceNote(question);
 const ready=kind==='survey'?survey.every((field,index)=>field.optional||(fields[index]??'').trim()!==''):kind==='multi'?chosen.length>0||other.trim()!=='':other.trim()!=='';
 function submit(event:FormEvent){
  event.preventDefault();
  if(open&&ready)onAnswer?.(kind==='survey'?surveyAnswerText(question,fields):answerText(question,kind==='multi'?chosen:[],other));
 }
 return <form className="chat-ask" data-open={onAnswer!==undefined||undefined} onSubmit={submit}>
  <fieldset disabled={!open}>
   <legend><span className="chat-ask-kind">{kindHints[question.kind]}<span className="chat-sr">: </span></span>{question.question}</legend>
   {status&&<p className="chat-ask-live" role="status">{status}</p>}
   {note&&<p className="chat-muted chat-ask-note">{note}</p>}
   {kind==='single'&&<ul className="chat-ask-options">
    {options.map(option=><li key={option.label}><button type="button" className="chat-ask-option" onClick={()=>{if(open)onAnswer?.(answerText(question,[option.label],''));}}>
     <strong>{option.label}</strong>{option.description&&<span>{option.description}</span>}
    </button></li>)}
   </ul>}
   {kind==='multi'&&!onAnswer&&<ul className="chat-ask-options">{options.map(option=><li key={option.label}><span className="chat-ask-option"><span><strong>{option.label}</strong>{option.description&&<span>{option.description}</span>}</span></span></li>)}</ul>}
   {kind==='multi'&&onAnswer&&<ul className="chat-ask-options">
    {options.map((option,index)=><li key={option.label}><label className="chat-ask-option" htmlFor={base+index}>
     <input id={base+index} type="checkbox" checked={chosen.includes(option.label)} onChange={event=>setChosen(list=>event.target.checked?[...list,option.label]:list.filter(label=>label!==option.label))}/>
     <span><strong>{option.label}</strong>{option.description&&<span>{option.description}</span>}</span>
    </label></li>)}
   </ul>}
   {kind==='survey'&&<div className="chat-ask-fields">
    {survey.map((field,index)=><label key={index} className="chat-ask-field" htmlFor={base+'f'+index}>
     <span>{field.label}{field.optional&&<span className="chat-muted"> (선택)</span>}</span>
     {field.long
      ?<textarea id={base+'f'+index} rows={3} maxLength={1500} value={fields[index]??''} placeholder={field.hint} onChange={event=>{const value=event.target.value;setFields(list=>{const next=[...list];next[index]=value;return next;});}}/>
      :<input id={base+'f'+index} type="text" maxLength={300} value={fields[index]??''} placeholder={field.hint} onKeyDown={event=>{if(event.key==='Enter'&&event.nativeEvent.isComposing)event.preventDefault();}} onChange={event=>{const value=event.target.value;setFields(list=>{const next=[...list];next[index]=value;return next;});}}/>}
    </label>)}
   </div>}
   {open&&(typed||kind==='multi'||kind==='survey')&&<div className="chat-ask-answer">
    {typed&&<input type="text" maxLength={2000} value={other} onChange={event=>setOther(event.target.value)}
     onKeyDown={event=>{if(event.key==='Enter'&&event.nativeEvent.isComposing)event.preventDefault();}} aria-label={kind==='text'?'답변':'직접 입력'}
     placeholder={question.placeholder??(kind==='text'?'답변을 입력하세요':'목록에 없으면 직접 입력')}/>}
    <button type="submit" disabled={!ready}>{kind==='multi'?'선택 보내기':kind==='survey'?'응답 보내기':'답변 보내기'}</button>
   </div>}
   {sending&&<p className="chat-muted chat-ask-note" role="status">답변을 보내는 중…</p>}
   {error&&<p className="chat-error" role="alert">{error}{uncertain&&' 전달 여부를 확인하지 못했습니다. 같은 답을 다시 보내면 같은 요청으로 처리되어 두 번 전달되지 않습니다.'}</p>}
  </fieldset>
  {/* 닫기: no answer at all (declined or ignored). Small and apart from the answer buttons, so it is not taken for one of them. */}
  {onClose&&<div className="chat-ask-dismiss">
   <button type="button" className="chat-ask-close" disabled={closing||sending} title="답하지 않고 이 질문을 닫습니다(거절·무시). 에이전트에게 그렇게 알립니다." onClick={onClose}>{closing?'닫는 중…':'답하지 않고 닫기'}</button>
   {closeError&&<span className="chat-error" role="alert">{closeError}</span>}
  </div>}
 </form>;
}

/** The 닫기 of an open question card: closes it by its ask id through the conversation's close route. */
function closeProps(live:LiveAnswers,askId:string){
 return {onClose:()=>live.close?.(askId),closing:live.closing?.has(askId)??false,closeError:live.closeErrors?.get(askId)??''};
}
/** The small mark on the tool row of a call a card asked about. */
function cardBadge(verdict:CardVerdict):string{return verdict.tone==='allow'?'✅ 허용됨':verdict.tone==='refuse'?'⛔ 거절됨':verdict.tone==='closed'?'⏹ 닫힘':'⏳ 전달 중';}
const promptTitle=(view:RunView)=>subAgentTitle(null,view.run.prompt);
/** Sends the answer to a question asked without waiting; `answered` are the steps answered from this window (until the server says so). */
export interface LiveAnswers {send:(stepId:string,text:string)=>void;answered:ReadonlySet<string>;sending:boolean;error:string;uncertain:boolean;
 /** Closes an open question without an answer (POST …/questions/close); `closing`: asks being closed from this window; `closeErrors` by ask id. */
 close?:(askId:string)=>void;closing?:ReadonlySet<string>;closeErrors?:ReadonlyMap<string,string>}
export function liveAskStatus(ask:AsyncAskView,terminal:boolean,sent:boolean):string{
 // Who chose what (any surface: here, another window, Discord, Telegram, Slack, the CLI), and where it went.
 // A confirmation card says what became of its call (▶ 실행됨, ⏹ 거절됨, ⏹ 중단됨), as the chat channels' cards do.
 if(ask.state==='answered'&&ask.via==='chat')return '💬 채팅으로 답함'+(ask.answer?': '+ask.answer:'')+' · '+(ask.by??'소유자')+(ask.delivered==='next'?' · 다음 작업으로 이어짐':' · 작업에 전달됨');
 if(ask.state==='answered')return (ask.answer?'✅ '+(ask.by??'소유자')+': '+ask.answer:'✅ 답변함')+(ask.delivered==='next'?' · 다음 작업으로 이어짐':' · '+(ask.question?answeredCardTail(ask.question,ask.answer??''):'작업에 전달됨'));
 if(ask.state==='closed')return ask.note??'⏹ 작업이 끝나 더 이상 필요 없음';
 if(sent)return '답변을 보냈습니다 · 작업에 전달하는 중…';
 return (terminal?'⏳ 답을 기다립니다 · 답하면 이어서 진행합니다':'⏳ 답을 기다리는 동안 작업은 계속됩니다 · 답하면 진행 중인 작업에 전달됩니다')+(ask.refused?' (요청자가 아닌 사람의 답 '+ask.refused+'건은 받지 않았습니다)':'');
}
/** A card's state as data (permission-card.tsx folds a settled one to a line); `sent` is an answer sent from this window the server has not reported yet. */
export function askResult(ask:AsyncAskView,sent:boolean):CardResult{
 if(ask.state==='answered')return {state:'answered',answer:ask.answer,by:ask.by};
 if(ask.state==='closed')return {state:'closed',note:ask.note};
 return {state:sent?'sending':'waiting'};
}
/** "질문 대기 1 · 백그라운드 작업 2": what goes on beside the run (native-async.ts); '' when nothing does. */
export function asyncSummary(view:RunView,terminal:boolean,jobsShown=false):string{
 const asks=Object.values(view.asks??{}).filter(ask=>ask.state==='waiting').length,jobs=jobsShown?0:(view.jobs??[]).filter(job=>job.state==='running'&&(!terminal||job.detached)).length;
 return [asks?'질문 대기 '+asks:'',jobs?'백그라운드 작업 '+jobs:''].filter(Boolean).join(' · ');
}
export function AgentMessage({view,nowMs,onCancel,onOpenSession,onOpenSources,onOpenTasks,onOpenWork,titleOf=promptTitle,onAnswer,sending=false,answerError='',answerUncertain=false,resumable=false,live,background=null}:{/** On the newest run once it ended: work the conversation started that still runs (agent-chat-background.tsx). */background?:BackgroundView|null;view:RunView;nowMs:number;onCancel:(runId:string)=>void;onOpenSession:(sessionId:string)=>void;onOpenSources:(runId:string)=>void;onOpenTasks?:()=>void;/** Shows one sub-agent or background command in the side panel (agent-chat-work-panel.tsx). */onOpenWork?:(target:WorkTarget)=>void;titleOf?:(view:RunView)=>string;onAnswer?:(text:string)=>void;sending?:boolean;answerError?:string;answerUncertain?:boolean;/** The newest run of its session ended without finishing: offer "이어서 진행" (agent-chat-resume.tsx). */resumable?:boolean;
 /** Answers to questions asked without waiting (ask_user, waiting in its call or with wait:false), by their step: sent like a message, they go into the working run. */live?:LiveAnswers}){
 const {run}=view,terminal=nativeTerminalStates.includes(run.state),items=chatItems(view.timeline),todos=useMemo(()=>runTodos(view.timeline),[view.timeline]);
 const sources=useMemo(()=>collectSources([view]),[view]),searches=sources.visits.filter(visit=>visit.kind==='search').length,total=sourceCount(sources);
 const startedAt=Date.parse(run.startedAt??run.createdAt),endedAt=run.finishedAt?Date.parse(run.finishedAt):nowMs;
 // Each sub-agent is drawn at the spawn_agent call that started it, small; the composer's chip counts the active ones.
 const placement=useMemo(()=>spawnPlacement(view.timeline,view.children),[view.timeline,view.children]);
 // Finished sub-agents are not drawn here any more (owner, 2026-12-20: they covered half of the conversation): only those at work keep
 // their small card, the rest is one chip with the count that opens the 태스크 side panel, where every one of them is listed.
 const finishedChildren=view.children.filter(child=>!isLiveState(child.run.state)),failedChildren=finishedChildren.filter(child=>child.run.state==='failed'||child.run.state==='interrupted').length;
 const openAgent=(sessionId:string)=>onOpenWork?onOpenWork({kind:'agent',sessionId}):onOpenSession(sessionId);
 // A background command or monitor sits at the call that started it.
 const jobRow=(stepId:string)=>{const job=onOpenWork&&view.jobs?.find(item=>item.toolCallId===stepId);return job?<JobRow job={job} nowMs={nowMs} onOpen={()=>onOpenWork!({kind:'job',runId:job.runId,jobId:job.jobId})}/>:null;};
 const childBlock=(child:RunView)=>!isLiveState(child.run.state)&&onOpenTasks?null:<div key={child.run.id} className="chat-thread-slot"><AgentRow detached={terminal&&isLiveState(child.run.state)} view={child} title={titleOf(child)} nowMs={nowMs} onOpen={()=>openAgent(child.run.sessionId)}/><WorktreeLine view={child} onOpen={onOpenSession}/></div>;
 // Work that outlives this run: the pill and one line say so. The answer, its failure and the composer stay as they are.
 const work=terminal?background:null,asyncLine=asyncSummary(view,terminal,work!==null);
 const showThinking=useShowThinking(),lastTool=view.timeline.at(-1),waiting=!terminal&&!view.streaming&&!(lastTool?.kind==='tool'&&lastTool.state==='running')&&!(showThinking&&lastTool?.kind==='thinking'&&lastTool.live);
 // wait_agent and cancel_agent name the children they act on by title; the newest reasoning stays open while the run works.
 const childTitles=useMemo(()=>new Map(view.children.map(child=>[child.run.id,titleOf(child)])),[view.children,titleOf]),childTitle=(id:string)=>childTitles.get(id);
 const latestThinking=view.timeline.findLast(step=>step.kind==='thinking')?.id;
 const askSteps=new Set(items.flatMap(item=>item.kind==='ask'?[item.step.id]:[]));
 const confirmCards=Object.entries(view.asks??{}).filter(([stepId,ask])=>ask.question&&!askSteps.has(stepId)&&permissionCardChoices(ask.question));
 // A project's worker that asks after its orchestrator's run ended journals its card under itself: shown here while it waits (or was
 // just answered from this window), since the conversation shows the worker only as its sub-session card.
 const childCards=useMemo(()=>{
  const found:[string,AsyncAskView][]=[];
  const walk=(child:RunView)=>{for(const [stepId,ask] of Object.entries(child.asks??{}))if(ask.question&&permissionCardChoices(ask.question))found.push([child.run.id+':'+stepId,ask]);child.children.forEach(walk);};
  view.children.forEach(walk);
  return found;
 },[view.children]).filter(([key,ask])=>ask.state==='waiting'||live?.answered.has(key));
 const toolIds=new Set(view.timeline.flatMap(step=>step.kind==='tool'?[step.id]:[]));
 const cardOf=(stepId:string,ask:AsyncAskView)=>{
  const sent=live?.answered.has(stepId)??false,question=ask.question!,choices=permissionCardChoices(question)!,result=askResult(ask,sent);
  const verdict=cardVerdict(choices,result),waiting=verdict===null;
  const node=<QuestionCard key={'confirm-'+stepId} question={question} {...ask.source?{source:ask.source}:{}} status={liveAskStatus(ask,terminal,sent)} result={result} {...ask.state==='waiting'&&live&&!sent?{onAnswer:(text:string)=>live.send(stepId,text),sending:live.sending,error:live.error,uncertain:live.uncertain}:{sending:false,error:''}}/>;
  return {node,verdict,waiting};
 };
 const rowCards=new Map<string,RowCard>(),bottomCards:{node:ReactNode;verdict:CardVerdict|null}[]=[];
 for(const [stepId,ask] of confirmCards){
  const card=cardOf(stepId,ask);
  if(toolIds.has(stepId))rowCards.set(stepId,{badge:card.verdict?cardBadge(card.verdict):'⏳ 확인 대기',tone:card.verdict?.tone??'waiting',waiting:card.waiting,card:card.node});
  else bottomCards.push(card);
 }
 for(const [stepId,ask] of childCards)bottomCards.push(cardOf(stepId,ask));
 const finalIndex=run.state==='succeeded'&&run.finalText?.trim()?items.findLastIndex(item=>item.kind==='say'&&item.step.text===run.finalText):-1;
 // Never hide a question or an owner intervention; they may still need attention.
 const fold=finalIndex>0&&!items.slice(0,finalIndex).some(item=>item.kind==='reply'||item.kind==='external'||item.kind==='notice'&&item.step.external)&&!items.slice(0,finalIndex).some(item=>item.kind==='ask'||item.kind==='steer'&&!item.step.wake)&&!confirmCards.some(([,ask])=>ask.state==='waiting');
 const renderItem=(item:typeof items[number],index:number)=>item.kind==='say'
    ?<div key={item.step.id} className="chat-say" data-final={index===finalIndex||index===items.length-1&&terminal||undefined}><Markdown text={item.step.text}/></div>
    :item.kind==='reply'?<ReplyStretchLine key={item.step.id} step={item.step}/>
    :item.kind==='external'?<ExternalReplyCard key={item.step.id} step={item.step}/>
    :item.kind==='steer'
     ?item.step.wake?<WakeNotice key={item.step.id} wake={item.step.wake} text={item.step.text} at={item.step.at} working/>:<div key={item.step.id} className="chat-steer">
      {/* What the owner typed while the run worked: shown as their input, as it was entered. */}
      <header><Avatar who="owner" name={item.step.sender}/><strong>{item.step.sender??'소유자'}</strong>{item.step.sender&&<small className="chat-channel-tag">Discord</small>}{item.step.at&&<time dateTime={item.step.at}>{formatTime(item.step.at)}</time>}</header>
      <p>{item.step.text}</p><Pictures items={item.step.attachments}/>
     </div>
     :item.kind==='compaction'
     ?<CompactionNotice key={item.step.id} step={item.step}/>
     :item.kind==='notice'
     ?item.step.external?<ExternalReplyCard key={item.step.id} step={item.step.external}/>:item.step.fold&&item.step.detail
      // The advisor's note (native-goals.ts): one folded line, the whole note on a click.
      ?<details key={item.step.id} className="chat-failover chat-notice-fold"><summary>{item.step.text}<time dateTime={item.step.at}>{formatTime(item.step.at)}</time></summary><p>{item.step.detail}</p></details>
      :<p key={item.step.id} className="chat-failover" role="status" title={item.step.detail}>{item.step.text}<time dateTime={item.step.at}>{formatTime(item.step.at)}</time></p>
     :item.kind==='artifact'
     ?<ArtifactCard key={item.step.id} saved={item.step.saved}/>
     :item.kind==='ask'
     ?view.asks?.[item.step.id]
      ?<QuestionCard key={item.step.id} question={item.question} status={liveAskStatus(view.asks[item.step.id]!,terminal,live?.answered.has(item.step.id)??false)} {...view.asks[item.step.id]!.state==='waiting'&&live&&!live.answered.has(item.step.id)?{onAnswer:(text:string)=>live.send(item.step.id,text),sending:live.sending,error:live.error,uncertain:live.uncertain,...live.close?closeProps(live,view.asks[item.step.id]!.askId):{}}:{sending:false,error:''}}/>
      :<QuestionCard key={item.step.id} question={item.question} {...index===items.length-1?{onAnswer,sending,error:answerError,uncertain:answerUncertain}:{sending:false,error:''}}/>
     :<WorkGroup key={item.id} steps={item.steps} live={!terminal} nowMs={nowMs} childTitle={childTitle} latestThinking={latestThinking} cards={rowCards} childCard={stepId=>{const child=placement.bySpawn.get(stepId);return child?childBlock(child):jobRow(stepId);}}/>;
 return <article className="chat-message chat-agent" data-state={run.state}>
  <Avatar who={run.role}/>
  <div className="chat-message-body">
   <header>
    <strong>{roleNames[run.role]}</strong>{work?<BackgroundPill counts={work.counts} last={run.state}/>:<StatePill state={run.state}/>}
    <time dateTime={run.createdAt}>{formatTime(run.createdAt)}</time>
    {!terminal&&<button type="button" className="chat-link-button" onClick={()=>onCancel(run.id)}>취소</button>}
   </header>
   {fold?<>
    <details className="chat-run-history"><summary>작업 내역{run.finishedAt&&Number.isFinite(startedAt)&&Number.isFinite(endedAt)&&endedAt>=startedAt?' · '+formatElapsed(startedAt,endedAt):''}{work&&' · 백그라운드 작업 중'}</summary>
     {items.slice(0,finalIndex).map((item,index)=>item.kind==='artifact'?null:renderItem(item,index))}
    </details>
    {/* What the run made stays in sight when its steps are folded. */}
    {items.slice(0,finalIndex).map((item,index)=>item.kind==='artifact'?renderItem(item,index):null)}
    {items.slice(finalIndex).map((item,index)=>renderItem(item,index+finalIndex))}
   </>:items.map(renderItem)}
   {/* Confirmation cards (native-safety.ts confirmQuestion) have no ask_user step: drawn from the run's questions, with the call they ask about.
       The card of a call listed above sits at that tool row; the rest (a worker's, or one whose call is not listed) stay here. */}
   {Object.values(view.asks??{}).filter(ask=>ask.question?.automation).map(ask=><AutomationApprovalCard key={ask.askId} card={ask.question!.automation!} trial={ask.trial} closed={ask.state==='waiting'?undefined:ask.answer??ask.note??'승인 요청이 닫혔습니다.'}/>)}
   {bottomCards.filter(card=>card.verdict===null).map(card=>card.node)}
   <SettledCards verdicts={bottomCards.flatMap(card=>card.verdict?[card.verdict]:[])} ended={terminal}>{bottomCards.filter(card=>card.verdict!==null).map(card=>card.node)}</SettledCards>
   {terminal&&<ReplySummary entries={view.replies??[]} external={view.externalReplies??[]}/>}
   {view.streaming&&<div className="chat-say chat-streaming" aria-live="polite"><Markdown text={view.streaming}/></div>}
   {run.role==='main'&&run.state==='succeeded'&&<SpokenAnswer runId={run.id} sessionId={run.sessionId} newest finishedAt={run.finishedAt}/>}
   {todos&&<TodoCard todos={todos} live={!terminal} stopped={runStopped(run.state)} inline/>}
   {view.children.map(child=>{
    const live=isLiveState(child.run.state),reply=live?child.timeline.findLast(step=>step.kind==='reply')?.turns.at(-1):child.finalReply;
    const started=Date.parse(child.run.startedAt??child.run.createdAt),finished=Date.parse(child.run.finishedAt??'');
    return <ExternalReplyCard key={'result-'+child.run.id} onOpen={()=>openAgent(child.run.sessionId)} step={{kind:'external',id:child.run.id,source:child.attempt?.engine?'cli':'worker',state:live?'running':child.run.state==='succeeded'?'done':'failed',sourceName:titleOf(child).slice(0,50),body:live?undefined:child.run.finalText??child.run.errorMessage??undefined,reply,reported:child.reportedReply,durationMs:Number.isFinite(finished)?Math.max(0,finished-started):undefined}}/>;
   })}
   {finishedChildren.length>0&&onOpenTasks&&<button type="button" className="chat-children-chip" data-failed={failedChildren>0||undefined} onClick={onOpenTasks} title="끝난 하위 에이전트와 백그라운드 작업은 오른쪽 태스크 패널에서 봅니다">
    <svg aria-hidden="true" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="10" height="7.5" rx="2"/><path d="M8 2.5V5M6 8.5h.01M10 8.5h.01"/></svg>
    하위 에이전트 {finishedChildren.length}개 끝남{failedChildren>0&&<b> · 실패 {failedChildren}</b>} ›
   </button>}
   {work&&<BackgroundLine work={work} nowMs={nowMs} onOpenSession={onOpenSession}/>}
   {asyncLine&&<p className="chat-async-status" role="status">{asyncLine}</p>}
   {run.state==='queued'&&run.waitReason&&<p className="chat-muted" role="status">{run.waitReason}{run.waitSetting&&<> <Link to={catalogueSettingsPath+'#agent.limits'}>동시 실행 한도 설정</Link></>}</p>}
   {waiting&&<p className="chat-typing" role="status"><i/><i/><i/><span className="chat-sr">{run.state==='queued'?'대기 중':'생각 중'}</span></p>}
   {!terminal&&run.state!=='queued'&&<LiveMeter view={view} nowMs={nowMs}/>}
   {run.state==='failed'&&<div role="alert" className="chat-failure">
    <strong>실행이 실패했습니다.{run.errorCode&&<> <code>{run.errorCode}</code></>}</strong>
    {run.errorMessage?<p>{run.errorMessage}</p>:<p className="chat-muted">모델 공급자가 원인을 알려 주지 않았습니다.</p>}
   </div>}
   {run.state==='interrupted'&&<div role="alert" className="chat-failure"><p>{run.errorMessage??'실행이 중단되었습니다.'}</p></div>}
   {resumable&&<ResumeControl sessionId={run.sessionId} runId={run.id} subject={run.role==='main'?'이 대화':'이 하위 에이전트'}/>}
   {total>0&&<button type="button" className="chat-sources-chip" onClick={()=>onOpenSources(run.id)}>
    출처 {total}개{searches>0&&<small>검색 {searches}회</small>}{sources.files.length>0&&<small>파일 {sources.files.length}개</small>}<span className="chat-sources-chip-open">보기 ›</span>
   </button>}
   {/* Children no spawn_agent call of this run names (a project's worker from an earlier run) follow the steps. */}
   {placement.orphans.map(childBlock)}
   {terminal&&<footer className="chat-meta">
    {run.state==='cancelled'&&<span>취소됨</span>}
    <span>{formatElapsed(startedAt,endedAt)}</span>
    {run.totalTokens>0&&<span>토큰 {run.totalTokens.toLocaleString('ko-KR')} · {run.turns}턴</span>}
    {run.model&&<span>{run.model}</span>}
   </footer>}
  </div>
 </article>;
}
