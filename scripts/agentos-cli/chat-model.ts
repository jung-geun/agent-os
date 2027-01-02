import {wakeIcons,wakeLine,wakeOf,type NativeWake} from '@agent-os/contracts/native-wake';
import {externalModelLabels,externalToolHeading,externalToolReply,externalToolSource,replyTokenText,replyPurposeLabels,ReplyPurpose,ModelReply,ReportedReply,type ExternalToolReply} from '@agent-os/contracts/native-reply';
import {NativeQuestion,NativeTodo,NativeTodoList,nativeTerminalStates,type NativeEvent,type NativeRun,type NativeRunState,type NativeSessionDetail} from '@agent-os/contracts/native-agent';
import {handoffNotice,shortDuration,thinkingHidden,toolBrief,toolOutcome} from '@agent-os/contracts/native-activity';
import {applyRunStatus,newRunStatus,runSummaryLine,modelBreakdown,type RunStatus} from '@agent-os/contracts/native-run-status';
import {impactLine} from '@agent-os/contracts/approval-summary';
import {clip,painter,wrap,type Paint} from './text.ts';

/*
 * The conversation as the terminal shows it, folded from a session snapshot and its event stream (the same events the web chat
 * reads, see apps/web/src/task-console-model.ts). Pure functions: no terminal, no network, so they are unit-tested directly.
 */

export type ChatItem=
 |{kind:'owner';text:string;sender?:string|undefined}
 |{kind:'text';text:string}
 |{kind:'thinking';text:string;live:boolean;hidden:boolean}
 |{kind:'tool';id:string;name:string;input:unknown;todoSnapshot?:unknown;source?:'antigravity-cli';state:'running'|'done'|'failed';summary?:string;durationMs?:number|null;exitCode?:number|undefined;external?:ExternalToolReply|undefined}
 |{kind:'notice';text:string;tone:'muted'|'warn'|'error';/** What the full-screen terminal shows instead, where a card carries the rest; null: nothing. */brief?:string|null};
export interface ChatRun {
 id:string;role:string;parentRunId:string|null;state:NativeRunState;prompt:string;rewoundAt?:string|null|undefined;sender:string|null;/** Why AgentOS itself started it (native-wake.ts): its prompt is then not a person's. */wake?:NativeWake|null;
 items:ChatItem[];streaming:string;finalText:string|null;errorMessage:string|null;
 /** Model, effort, turns and tokens as its events tell (native-run-status.ts), and when it started and ended (ms), for a sub-agent's summary line. */
 status:RunStatus;startedAt:number|null;endedAt:number|null;
}
/** A question waiting for the owner (run.question "asked"): ask_user or a confirmation card (`question.call`), answered by its askId. */
export interface ChatAsk {askId:string;runId:string;question:NativeQuestion;state:'waiting'|'answered'|'closed';trial?:string}
export interface ChatModel {sessionId:string;title:string;
 /** Set when the session is a sub-agent's own: the conversation it belongs to. Its runs are then shown as the conversation itself. */
 parentSessionId?:string|null|undefined;runs:ChatRun[];lastSeq:number;truncated:boolean;context:{tokens:number;window:number}|null;
 /** The conversation's permission mode (the snapshot's session, then what this terminal switched it to). */
 mode?:string|null|undefined;
 /** Questions of its runs by askId, in the order asked (the agent TUI draws the open ones as cards). */
 asks?:ChatAsk[]|undefined}

const runFrom=(run:Pick<NativeRun,'id'|'role'|'parentRunId'|'state'|'prompt'|'finalText'|'errorMessage'>&{wake?:NativeWake|null|undefined;sender?:string|null|undefined;model?:string|null|undefined;turns?:number|undefined;totalTokens?:number|undefined;startedAt?:string|null|undefined;finishedAt?:string|null|undefined;rewoundAt?:string|null|undefined}):ChatRun=>{
 const status=newRunStatus(),at=(value:string|null|undefined)=>value?Date.parse(value):NaN;
 status.model=run.model??null;status.turns=run.turns??0;status.tokens=run.totalTokens??0;
 return {id:run.id,role:run.role,parentRunId:run.parentRunId,state:run.state,prompt:run.prompt,rewoundAt:run.rewoundAt,sender:run.sender??null,...run.wake?{wake:run.wake}:{},items:[],streaming:'',finalText:run.finalText,errorMessage:run.errorMessage,status,startedAt:Number.isFinite(at(run.startedAt))?at(run.startedAt):null,endedAt:Number.isFinite(at(run.finishedAt))?at(run.finishedAt):null};
};
export function emptyChat(sessionId:string,title=''):ChatModel{return {sessionId,title,runs:[],lastSeq:0,truncated:false,context:null};}
/** In a sub-agent's own session its runs belong to a run elsewhere: they are the top of what is shown here. */
const rootOf=(model:ChatModel,run:ChatRun)=>{if(model.parentSessionId&&!model.runs.some(other=>other.id===run.parentRunId))run.parentRunId=null;return run;};
/** The model of a snapshot: its runs (oldest first) and their recorded events. */
export function chatFromDetail(detail:NativeSessionDetail):ChatModel{
 const model:ChatModel={sessionId:detail.session.id,title:detail.session.title,runs:detail.runs.map(runFrom),lastSeq:0,truncated:detail.truncated,context:null,mode:detail.session.permissionMode??null};
 model.parentSessionId=detail.session.parentSessionId;
 if(model.parentSessionId)for(const run of model.runs)rootOf(model,run);
 for(const event of detail.events)applyEvent(model,event);
 model.lastSeq=Math.max(model.lastSeq,detail.lastSeq);
 // A final answer whose event was trimmed away still shows (the run row carries it).
 for(const run of model.runs)if(run.finalText&&!run.items.some(item=>item.kind==='text'&&item.text===run.finalText))run.items.push({kind:'text',text:run.finalText});
 return model;
}
const closeThinking=(run:ChatRun)=>{const last=run.items.at(-1);if(last?.kind==='thinking')last.live=false;};
const str=(value:unknown)=>typeof value==='string'?value:'';
/** Adds one event (in seq order; an older or repeated seq is ignored). Returns whether the run list itself changed (a new run). */
export function applyEvent(model:ChatModel,event:NativeEvent):{newRun:boolean}{
 if(event.seq<=model.lastSeq)return {newRun:false};
 model.lastSeq=event.seq;
 let run=model.runs.find(item=>item.id===event.runId),newRun=false;
 if(!run){
  // Known only from the stream: the prompt comes with the next snapshot, or from what this terminal just sent.
  run=runFrom({id:event.runId,role:event.role,parentRunId:event.parentRunId,state:'queued',prompt:'',finalText:null,errorMessage:null,sender:str(event.payload.sender)||null});
  model.runs.push(rootOf(model,run));newRun=true;
 }
 const p=event.payload,before=run.status.reply;
 applyRunStatus(run.status,{type:event.type,payload:p});
 const when=Date.parse(event.at);
 if(event.type==='run.started'&&Number.isFinite(when))run.startedAt=when;
 if(event.type==='run.finished'&&Number.isFinite(when))run.endedAt=when;
 switch(event.type){
  case 'run.queued':run.state='queued';break;
  case 'run.started':run.state='running';break;
  case 'message.delta':run.streaming+=str(p.text);break;
  case 'message.thinking':{
   const last=run.items.at(-1);
   const step=last?.kind==='thinking'&&last.live?last:{kind:'thinking' as const,text:'',live:true,hidden:false};
   if(step!==last)run.items.push(step);
   step.text=(step.text+str(p.text)).slice(-20_000);
   if(p.redacted===true&&!step.text.trim())step.hidden=true;
   if(p.final===true)step.live=false;
   break;
  }
  case 'message.interim':case 'message.final':{
   closeThinking(run);
   const reported=ReportedReply.safeParse(p.reportedReply).data;
   if(reported)run.items.push({kind:'notice',tone:'muted',text:['CLI 에이전트',reported.model??'모델 정보 없음',reported.effort,replyTokenText(reported.tokens),typeof reported.durationMs==='number'?shortDuration(reported.durationMs):null].filter(Boolean).join(' · ')});
   run.items.push({kind:'text',text:str(p.text)});run.streaming='';break;
  }
  case 'run.steered':{
   const wake=wakeOf(p.wake,p.sender,str(p.text));
   if(wake){run.items.push({kind:'notice',text:wakeIcons[wake.kind]+' '+wakeLine(wake,true),tone:'muted'});break;}
   run.items.push({kind:'owner',text:str(p.text),sender:str(p.sender)||undefined});break;
  }
  case 'tool.start':{
   closeThinking(run);
   const id=str(p.toolCallId);
   const cli=p.source==='antigravity-cli',source=cli?undefined:externalToolSource(str(p.name));
   const external=source?{source,sourceName:source==='a2a'&&p.input&&typeof p.input==='object'?str((p.input as {peer?:unknown}).peer).slice(0,32):undefined}:undefined;
   if(!run.items.some(item=>item.kind==='tool'&&item.id===id))run.items.push({kind:'tool',id,name:str(p.name),input:p.input,state:'running',...cli?{source:'antigravity-cli'}:{},...external?{external}:{}});
   break;
  }
  case 'tool.result':{
   const id=str(p.toolCallId),existing=run.items.find((item):item is Extract<ChatItem,{kind:'tool'}>=>item.kind==='tool'&&item.id===id);
   const external=p.source==='antigravity-cli'?undefined:externalToolReply(p);
   const result={...Array.isArray(p.todos)?{todoSnapshot:p.todos}:{},...external?{external}:{},state:(p.isError===true||p.externalFailed===true?'failed':'done') as 'done'|'failed',summary:str(p.summary),durationMs:typeof p.durationMs==='number'?p.durationMs:null,exitCode:typeof p.exitCode==='number'?p.exitCode:undefined};
   if(existing)Object.assign(existing,result);
   else run.items.push({kind:'tool',id,name:str(p.name),input:undefined,...p.source==='antigravity-cli'?{source:'antigravity-cli'}:{},...result});
   break;
  }
  case 'run.usage':{
   const reply=run.status.reply;
   if(reply&&reply!==before&&(!before||reply.model!==before.model||reply.connectionId!==before.connectionId||reply.effort!==before.effort)){
    run.items.push({kind:'notice',tone:'muted',text:[before&&str(p.changeReason),reply.name,reply.effort,reply.connectionLabel,replyTokenText(reply.tokens),reply.requestedModel&&'요청: '+reply.requestedModel].filter(Boolean).join(' · ')});
   }
   if((run.role==='main'||model.parentSessionId)&&typeof p.contextTokens==='number'&&typeof p.contextWindow==='number')model.context={tokens:p.contextTokens,window:p.contextWindow};break;
  }
  case 'run.aux_reply':{const {data:reply}=ModelReply.safeParse(p.reply),{data:purpose}=ReplyPurpose.safeParse(p.purpose);if(reply&&purpose){run.items.push({kind:'notice',tone:'muted',text:['보조',replyPurposeLabels[purpose],reply.name,reply.effort,replyTokenText(reply.tokens)].filter(Boolean).join(' · ')});}break;}
  case 'run.advice':{
   const reply=ModelReply.safeParse(p.reply).data,body=str(p.advice)||str(p.text);
   if(body)run.items.push({kind:'notice',tone:'muted',text:[p.source==='neon'?'Neon':'조언 모델',reply?.name??'모델 정보 없음',reply?.effort,replyTokenText(reply?.tokens),body].filter(Boolean).join(' · ')});
   break;
  }
  // A confirmation card (native-safety.ts confirmQuestion): its question, the tool and its input whole; closed when its run ended.
  case 'run.question':{
   const askId=str(p.askId).slice(0,40),asks=model.asks??=[];
   if(askId&&p.state==='asked'){const asked=NativeQuestion.safeParse(p.ask);if(asked.success&&!asks.some(item=>item.askId===askId))asks.push({askId,runId:run.id,question:asked.data,state:'waiting'});}
   else if(askId&&p.state==='trial'&&typeof p.note==='string'){const card=asks.find(item=>item.askId===askId);if(card)card.trial=p.note;}
   else if(askId&&(p.state==='answered'||p.state==='closed')){const known=asks.find(item=>item.askId===askId);if(known)known.state=p.state;}
   if(p.state==='asked'){
    const asked=NativeQuestion.safeParse(p.ask);
    if(asked.success&&asked.data.call){
     const call=asked.data.call;
     run.items.push({kind:'notice',text:'🛡️ '+asked.data.question,tone:'warn',brief:'🛡️ 승인 요청 · '+call.tool});
     run.items.push({kind:'notice',text:'도구: '+call.tool+(call.redacted?' · 비밀값은 [가림]':'')+(call.truncated?' · 가운데 생략':''),tone:'muted',brief:null});
     if(call.impact)run.items.push({kind:'notice',text:'삭제 영향: '+impactLine(call.impact),tone:'muted',brief:null});
     run.items.push({kind:'notice',text:call.input,tone:'muted',brief:null});
    }
   }else if(p.state==='closed')run.items.push({kind:'notice',text:str(p.note)||'⏹ 작업이 끝나 더 이상 필요 없음',tone:'muted'});
   break;
  }
  case 'run.compacted':run.items.push({kind:'notice',text:'🗜 컨텍스트를 압축했습니다',tone:'muted'});break;
  case 'run.compaction_failed':run.items.push({kind:'notice',text:'🗜 컨텍스트 압축 실패: '+str(p.reason),tone:'warn'});break;
  case 'run.retry':run.streaming='';run.items.push({kind:'notice',text:'🔁 다시 시도합니다'+(str(p.reason)?': '+str(p.reason):''),tone:'warn'});break;
  case 'session.titled':model.title=str(p.title)||model.title;break;
  // A command moved to a background job because a message arrived (native-async.ts): said where it happened, as in the web chat.
  case 'run.job':if(p.handedOff===true&&p.state==='running'&&str(p.jobId))run.items.push({kind:'notice',text:handoffNotice(str(p.label)||'명령',str(p.jobId)),tone:'muted'});break;
  case 'run.finished':{
   closeThinking(run);run.streaming='';
   for(const ask of model.asks??[])if(ask.runId===run.id&&ask.state==='waiting'&&ask.question.call)ask.state='closed';
   const state=str(p.state) as NativeRunState;
   if(nativeTerminalStates.includes(state))run.state=state;
   if(str(p.errorMessage))run.errorMessage=str(p.errorMessage);
   const rows=(run.status.replies??[]).map(reply=>[reply.purpose&&'보조 '+replyPurposeLabels[reply.purpose],reply.name,reply.turns+'턴',replyTokenText(reply.tokens)].filter(Boolean).join(' · '));
   for(const reply of run.status.externalReplies??[])rows.push([externalModelLabels[reply.source],reply.name,'응답 '+reply.answers+'회',replyTokenText(reply.tokens)].filter(Boolean).join(' · '));
   if(rows.length)run.items.push({kind:'notice',tone:'muted',text:['모델별 사용량',...rows].join('\n')});
   break;
  }
  default:break;
 }
 return {newRun};
}
/** Records a message this terminal just sent, so its run shows the prompt before the next snapshot. */
export function notePrompt(model:ChatModel,runId:string,prompt:string,steered:boolean){
 const run=model.runs.find(item=>item.id===runId);
 if(steered){if(run&&!run.items.some(item=>item.kind==='owner'&&item.text===prompt))run.items.push({kind:'owner',text:prompt});return;}
 if(run){if(!run.prompt)run.prompt=prompt;return;}
 model.runs.push(runFrom({id:runId,role:'main',parentRunId:null,state:'queued',prompt,finalText:null,errorMessage:null}));
}
/** Runs known only from the stream whose prompt still has to be read from a snapshot. */
export const needsSnapshot=(model:ChatModel)=>model.runs.some(run=>run.role==='main'&&run.parentRunId===null&&run.prompt==='');
/** The main run still working (queued or running), if any. */
export function activeRun(model:ChatModel):ChatRun|null{
 // The working one first: follow-ups ("끝난 뒤 보내기") wait as queued runs after it, and /stop means the work in progress.
 const open=[...model.runs].reverse().filter(run=>run.parentRunId===null&&!nativeTerminalStates.includes(run.state));
 return open.find(run=>run.state==='running')??open[0]??null;
}
/** The newest todo list of the newest main run that wrote one. */
export function latestTodos(model:ChatModel):{todos:NativeTodo[];stopped:boolean}|null{
 for(const run of [...model.runs].reverse()){
  if(run.parentRunId!==null)continue;
  for(const item of [...run.items].reverse()){
   if(item.kind!=='tool'||item.name!=='todo_write'||item.source==='antigravity-cli'||item.state!=='done')continue;
   if(Array.isArray(item.todoSnapshot)){
    const todos=item.todoSnapshot.flatMap(raw=>{const parsed=NativeTodo.safeParse(raw);return parsed.success?[parsed.data]:[];});
    return todos.length?{todos,stopped:['failed','cancelled','interrupted'].includes(run.state)}:null;
   }
   const parsed=NativeTodoList.safeParse(item.input);
   if(parsed.success)return !parsed.data.todos.length?null:{todos:parsed.data.todos,stopped:['failed','cancelled','interrupted'].includes(run.state)};
  }
 }
 return null;
}
/** The questions still waiting for an answer (newest last). */
export const openAsks=(model:ChatModel):ChatAsk[]=>(model.asks??[]).filter(ask=>ask.state==='waiting');
/** The question the newest main run ended by asking (ask_user as its last step), waiting for the owner's answer. */
export function pendingQuestion(model:ChatModel):NativeQuestion|null{
 const run=[...model.runs].reverse().find(item=>item.parentRunId===null);
 if(!run||run.state!=='succeeded')return null;
 const last=[...run.items].reverse().find(item=>item.kind!=='notice');
 if(last?.kind!=='tool'||last.name!=='ask_user'||last.state!=='done')return null;
 const parsed=NativeQuestion.safeParse(last.input);
 return parsed.success?parsed.data:null;
}
/** The owner's answer as the next message; it repeats the question so it stands on its own (as the web chat's answerText). */
export function answerText(question:NativeQuestion,chosen:readonly string[],other:string):string{
 const labels=(question.options??[]).map(option=>option.label).filter(label=>chosen.includes(label));
 return '질문: '+question.question+'\n답변: '+[...labels,...other.trim()?[other.trim()]:[]].join(', ');
}

/** One tool call on one line, as the web shows it: state, icon, name, key argument, duration and outcome. */
export function toolLine(item:Extract<ChatItem,{kind:'tool'}>):string{
 if(item.external)return externalToolHeading(item.external,item.state,item.durationMs);
 const brief=item.source==='antigravity-cli'?{icon:'🔧',name:item.name+' (Antigravity CLI)',arg:str(item.input).replace(/\s+/g,' ').slice(0,80)}:toolBrief(item.name,item.input,{max:80});
 const mark=item.state==='running'?'…':item.state==='failed'?'✗':'✓';
 const duration=item.durationMs!==null&&item.durationMs!==undefined?shortDuration(item.durationMs):'';
 const outcome=item.state==='running'?'':toolOutcome(item.source==='antigravity-cli'?'agy':item.name,item.summary,item.state==='failed',item.exitCode,60);
 return [mark+' '+brief.icon+' '+brief.name,brief.arg,duration?'('+duration+')':'',outcome?'→ '+outcome:''].filter(Boolean).join(' ');
}
const stateWords:Record<NativeRunState,string>={queued:'대기 중',running:'작업 중',succeeded:'완료',failed:'실패',cancelled:'취소됨',interrupted:'중단됨'};
export const runStateText=(state:NativeRunState)=>stateWords[state];

export interface RenderOptions {width:number;showThinking:boolean;paint?:Paint|undefined;/** The time now (ms), for how long a working sub-agent has run. */now?:number|undefined}
/** A sub-agent's one-line summary, the words the web card and Discord use: "Opus 5.5 · effort high · 턴 7 · 토큰 3.8M · 2분 3초". */
export function runSummary(run:ChatRun,now=Date.now()):string{
 const started=run.startedAt,end=run.endedAt??now;
 return runSummaryLine(run.status,{elapsedMs:started!==null?Math.max(0,end-started):null})+modelBreakdown(run.status);
}
/** The whole conversation as display lines (already wrapped to `width`). */
export function renderChat(model:ChatModel,options:RenderOptions):string[]{
 const paint=options.paint??painter(false),width=Math.max(20,options.width),lines:string[]=[];
 const push=(text:string,tone?:Parameters<Paint>[0],indent=''):void=>{for(const line of wrap(text,width-indent.length))lines.push(tone?paint(tone,indent+line):indent+line);};
 const children=(id:string)=>model.runs.filter(run=>run.parentRunId===id);
 if(model.truncated)push('(앞부분 기록은 생략되었습니다)','muted');
 const renderRun=(run:ChatRun,indent:string)=>{
  const main=run.parentRunId===null;
  if(main){
   if(run.prompt){lines.push('');push('🧑 '+(run.sender?run.sender+': ':'')+run.prompt,'bold',indent);}
  }else{
   push('🤖 하위 에이전트 ('+run.role+') · '+runStateText(run.state)+(run.prompt?' — '+clip(run.prompt.replace(/\s+/g,' '),Math.max(10,width-30-indent.length)):''),'accent',indent);
   const summary=runSummary(run,options.now);
   if(summary)push('🧠 '+summary,'muted',indent+'│ ');
  }
  const inner=main?indent:indent+'│ ';
  for(const item of run.items){
   switch(item.kind){
    case 'owner':push('🧑 '+(item.sender?item.sender+': ':'')+item.text,'bold',inner);break;
    case 'text':if(main){lines.push('');push(item.text,undefined,inner);}else push('↳ '+clip(item.text.replace(/\s+/g,' '),Math.max(10,width-inner.length-4)),'muted',inner);break;
    case 'thinking':
     if(item.hidden){if(options.showThinking)push('💭 '+thinkingHidden,'muted',inner);break;}
     if(!item.text.trim())break;
     if(options.showThinking)push('💭 '+item.text.trim(),'muted',inner);
     else if(item.live)push('💭 생각 중… (t: 생각 보기)','muted',inner);
     break;
    case 'tool':{
     if(item.name==='todo_write'&&item.state!=='failed')break;
     if(item.name==='ask_user'&&item.state==='done'){const q=NativeQuestion.safeParse(item.input);if(q.success){push('❓ '+q.data.question,'accent',inner);break;}}
     push(clip(toolLine(item),width-inner.length),item.state==='failed'?'error':item.state==='running'?'accent':'muted',inner);
     if(item.name==='spawn_agent')for(const child of children(run.id).filter(child=>!renderedChildren.has(child.id))){renderedChildren.add(child.id);renderRun(child,inner+'  ');break;}
     break;
    }
    case 'notice':push(item.text,item.tone,inner);break;
   }
  }
  for(const child of children(run.id))if(!renderedChildren.has(child.id)){renderedChildren.add(child.id);renderRun(child,inner+'  ');}
  if(run.streaming.trim()){lines.push('');push(run.streaming,undefined,inner);}
  if(main&&(run.state==='failed'||run.state==='interrupted'||run.state==='cancelled'))push('⚠️ '+runStateText(run.state)+(run.errorMessage?': '+run.errorMessage:'')+' — /continue 로 이어서 진행할 수 있습니다','warn',inner);
 };
 const renderedChildren=new Set<string>();
 for(const run of model.runs)if(run.parentRunId===null||!model.runs.some(other=>other.id===run.parentRunId))renderRun(run,'');
 const todos=latestTodos(model);
 if(todos){
  lines.push('');push('📋 할 일','bold');
  for(const todo of todos.todos){
   const mark=todo.status==='completed'?'[x]':todo.status==='in_progress'?'[>]':todos.stopped?'[-]':'[ ]';
   push(mark+' '+todo.content,todo.status==='completed'?'muted':todo.status==='in_progress'?'accent':undefined,'  ');
  }
 }
 return lines;
}
