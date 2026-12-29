import {wakeLine} from '@agent-os/contracts/native-wake';
import {ExternalModelSummary,externalModelLabels,externalToolReply,externalToolHeading,replyTokenText,replyPurposeLabels,ReplyPurpose,ReportedReply,type ExternalToolReply,ModelReply,ModelReplySummary,redactReplyAccounts,type ModelReply as Reply} from '@agent-os/contracts/native-reply';
import {chromium} from 'playwright';
import {AppError} from '@agent-os/contracts';
import {NativeQuestion,NativeTodoList,type NativeEvent,type NativeRun,type NativeSession,type NativeTodo} from '@agent-os/contracts/native-agent';
import {compactionCostLine,compactionEntry,compactionFailureNotice,compactionNotice} from '@agent-os/contracts/native-compaction';
import {questionText} from './native-agent.ts';
import {thinkingHidden} from '@agent-os/contracts/native-activity';
import {maskArgs} from './mcp-approvals.ts';

/** A conversation as exported: the session with every run and recorded step it has. */
export interface ExportInput {session:NativeSession;runs:NativeRun[];events:NativeEvent[]}
export function redactExportAccounts(input:ExportInput):ExportInput{
 const attribution=new Set(['run.started','run.model_changed','run.failover','run.retry','run.usage','run.aux_reply','run.finished','run.advice','message.final','message.interim','tool.result']);
 return {...input,events:input.events.map(event=>{
  if(!attribution.has(event.type))return event;
  const payload={...event.payload};
  for(const key of ['reply','replies','externalReplies','reportedReply','externalName','from','to','connectionLabel','model','modelName',...['run.failover','run.retry','run.model_changed'].includes(event.type)?['text','reason']:[]]){
   if(key in payload)payload[key]=redactReplyAccounts({value:payload[key]}).value;
  }
  return {...event,payload};
 })};
}
function replyText(reply:Reply){
 const u=reply.tokens;
 return [reply.name,reply.provider,reply.effort,reply.connectionLabel,reply.requestedModel&&'요청: '+reply.requestedModel,reply.turn&&reply.turn+'턴',u?.input!=null?'입력 '+u.input:'',u?.output!=null?'출력 '+u.output:'',u?.cacheRead!=null?'캐시 읽기 '+u.cacheRead:'',u?.cacheWrite!=null?'캐시 쓰기 '+u.cacheWrite:'',u?.reasoning!=null?'추론 '+u.reasoning:'',u?.total!=null?'합계 '+u.total:'',reply.durationMs!=null?reply.durationMs+'ms':''].filter(Boolean).join(' · ');
}
export const exportFormats=['md','json','html','pdf','trajectory'] as const;
export type ExportFormat=typeof exportFormats[number];

type Step=
 |{kind:'say';text:string}
 |{kind:'owner';text:string}
 |{kind:'note';text:string;external?:boolean}
 /** Reasoning the model showed (`hidden`: the provider kept it hidden); `open` while more of it may follow. */
 |{kind:'think';text:string;hidden:boolean;open:boolean}
 |{kind:'tool';name:string;detail:string;state:'done'|'failed'|'running';summary:string};
/** One instruction and the work done for it; a child agent's turn is nested under the turn that started it. */
export interface Turn {run:NativeRun;steps:Step[];todos:NativeTodo[]|null;children:Turn[]}

const clip=(value:string,max:number)=>value.length>max?value.slice(0,max-1)+'…':value;
const field=(input:unknown,key:string)=>typeof input==='object'&&input!==null&&typeof (input as Record<string,unknown>)[key]==='string'?(input as Record<string,string>)[key]!:'';
/** The one line that says what a tool call did. */
function toolDetail(name:string,input:unknown):string{
 switch(name){
  case 'exec':return clip(field(input,'command'),300);
  case 'read_file':case 'write_file':case 'edit_file':case 'list_dir':return field(input,'path');
  case 'browser':return [field(input,'action'),field(input,'url')].filter(Boolean).join(' ');
  case 'spawn_agent':return [field(input,'role'),clip(field(input,'task'),200)].filter(Boolean).join(' · ');
  case 'memory_search':return field(input,'query');
  case 'memory_remember':return field(input,'title');
  default:return '';
 }
}
const toolNames:Record<string,string>={exec:'명령 실행',read_file:'파일 읽기',write_file:'파일 쓰기',edit_file:'파일 수정',list_dir:'폴더 보기',browser:'브라우저',spawn_agent:'하위 에이전트 시작',wait_agent:'하위 에이전트 대기',list_agents:'하위 에이전트 목록',cancel_agent:'하위 에이전트 취소',memory_search:'기억 검색',memory_remember:'기억 저장',agentos_upgrade:'AgentOS 업그레이드',todo_write:'할 일 갱신',context_compact:'컨텍스트 압축'};
const roleNames={main:'에이전트',coding:'하위 에이전트',task:'하위 에이전트'} as const;
const when=(iso:string|null)=>iso?new Date(iso).toLocaleString('ko-KR',{timeZone:'Asia/Seoul',hour12:false}):'';

/** Folds the recorded events of every run into turns, oldest first; steps keep the order they happened in. */
export function buildTurns({runs,events}:ExportInput):Turn[]{
 const turns=new Map<string,Turn>(runs.map(run=>[run.id,{run,steps:[],todos:null,children:[]}]));
 const tools=new Map<string,Step&{kind:'tool'}>();
 for(const event of events){
  const turn=turns.get(event.runId);
  if(!turn)continue;
  const payload=event.payload;
  switch(event.type){
   case 'run.usage':case 'run.aux_reply':{
    const {data:reply}=ModelReply.safeParse(payload.reply);
    const {data:purpose}=ReplyPurpose.safeParse(payload.purpose);
    if(reply)turn.steps.push({kind:'note',text:[event.type==='run.aux_reply'?'보조':null,purpose?replyPurposeLabels[purpose]:null,replyText(reply)].filter(Boolean).join(' · ')});
    break;
   }
   case 'run.finished':{
    if(Array.isArray(payload.replies))for(const value of payload.replies){
     const {data:reply}=ModelReplySummary.safeParse(value);
     if(reply)turn.steps.push({kind:'note',text:'모델별 · '+(reply.purpose?'보조 '+replyPurposeLabels[reply.purpose]+' · ':'')+replyText({...reply,turn:reply.turns})});
    }
    if(Array.isArray(payload.externalReplies))for(const value of payload.externalReplies){
     const {data:reply}=ExternalModelSummary.safeParse(value);
     if(reply)turn.steps.push({kind:'note',external:true,text:['모델별',externalModelLabels[reply.source],reply.name,'응답 '+reply.answers+'회',replyTokenText(reply.tokens)].filter(Boolean).join(' · ')});
    }
    break;
   }
   case 'run.advice':{
    const {data:reply}=ModelReply.safeParse(payload.reply),text=typeof payload.advice==='string'?payload.advice:typeof payload.text==='string'?payload.text:'';
    if(text)turn.steps.push({kind:'note',external:true,text:(payload.source==='neon'?'Neon':'조언 모델')+' · '+(reply?replyText(reply):typeof payload.model==='string'&&payload.model.trim()?payload.model:'모델 정보 없음')+'\n'+text});
    break;
   }
   case 'message.final':case 'message.interim':if(typeof payload.text==='string'){
    const {data:reported}=ReportedReply.safeParse(payload.reportedReply);
    if(reported)turn.steps.push({kind:'note',external:true,text:['CLI 에이전트',reported.model??'모델 정보 없음',reported.effort,replyTokenText(reported.tokens),typeof reported.durationMs==='number'?reported.durationMs+'ms':null].filter(Boolean).join(' · ')});
    turn.steps.push({kind:'say',text:payload.text});
    }break;
   case 'message.thinking':{
    const last=turn.steps.at(-1),text=typeof payload.text==='string'?payload.text:'';
    if(last?.kind==='think'&&last.open)last.text+=text;
    else turn.steps.push({kind:'think',text,hidden:false,open:true});
    const step=turn.steps.at(-1) as Step&{kind:'think'};
    if(payload.redacted===true&&!step.text.trim())step.hidden=true;
    if(payload.final===true)step.open=false;
    break;
   }
   case 'run.steered':if(typeof payload.text==='string')turn.steps.push({kind:'owner',text:payload.text});break;
   case 'run.compacted':case 'run.compaction_failed':{
    // "🗜 컨텍스트 압축 (자동) · 142k → 38k 토큰 (−73%) · 메시지 84개 요약 · <time> · <model, time, cost>", with the summary's start.
    const entry=compactionEntry(event.type,payload,event.at);
    if(!entry)break;
    if(entry.kind==='failed'){turn.steps.push({kind:'note',text:compactionFailureNotice(entry.failure)+' · '+when(entry.at)});break;}
    const {record}=entry,cost=compactionCostLine(record);
    turn.steps.push({kind:'note',text:compactionNotice(record)+' · '+when(entry.at)+(cost&&record.method!=='local'?' · 요약 모델 '+cost:'')+(record.summaryExcerpt?'\n요약: '+record.summaryExcerpt:'')});
    break;
   }
   case 'tool.start':{
    const name=String(payload.name),id=String(payload.toolCallId);
    if(name==='todo_write'){const list=NativeTodoList.safeParse(payload.input);if(list.success)turn.todos=list.data.todos.length?list.data.todos:null;break;}
    const question=name==='ask_user'?NativeQuestion.safeParse(payload.input):undefined;
    if(question?.success){turn.steps.push({kind:'say',text:questionText(question.data)});break;}
    const step:Step&{kind:'tool'}={kind:'tool',name,detail:toolDetail(name,payload.input),state:'running',summary:''};
    tools.set(id,step);turn.steps.push(step);break;
   }
   case 'tool.result':{
    if(payload.name==='todo_write'&&payload.isError!==true&&Array.isArray(payload.todos)){const saved=NativeTodoList.shape.todos.safeParse(payload.todos.slice(0,20));if(saved.success)turn.todos=saved.data.length?saved.data:null;}
    const step=tools.get(String(payload.toolCallId));
    const state=payload.isError===true||payload.externalFailed===true?'failed':'done',body=typeof payload.summary==='string'?payload.summary:'';
    const external=externalToolReply(payload);
    if(external){
     const note={kind:'note' as const,external:true,text:externalToolHeading(external,state,typeof payload.durationMs==='number'?payload.durationMs:null)+(body?'\n'+body:'')};
     const at=step?turn.steps.indexOf(step):-1;
     if(at>=0)turn.steps[at]=note;else turn.steps.push(note);
    }else if(step){step.state=state;step.summary=body;}
    break;
   }
  }
 }
 // The run row keeps the final answer even when its event was pruned.
 for(const turn of turns.values()){
  const {finalText}=turn.run;
  if(finalText&&!turn.steps.some(step=>step.kind==='say'&&step.text===finalText))turn.steps.push({kind:'say',text:finalText});
 }
 const roots:Turn[]=[];
 for(const run of runs){
  const turn=turns.get(run.id)!,parent=run.parentRunId?turns.get(run.parentRunId):undefined;
  (parent?parent.children:roots).push(turn);
 }
 return roots;
}

const stateNames:Record<NativeRun['state'],string>={queued:'대기 중',running:'작업 중',succeeded:'완료',failed:'실패',cancelled:'취소됨',interrupted:'중단됨'};
const todoMarks={pending:'[ ]',in_progress:'[~]',completed:'[x]'} as const;
const meta=(run:NativeRun)=>[stateNames[run.state],run.model,run.totalTokens?'토큰 '+run.totalTokens.toLocaleString('ko-KR')+' · '+run.turns+'턴':''].filter(Boolean).join(' · ');

export function exportJson(input:ExportInput){
 return JSON.stringify({format:'agentos-chat',version:1,exportedAt:new Date().toISOString(),session:input.session,runs:input.runs,events:input.events},null,2);
}

/** One line of the trajectory export: a step of the work, in the order it happened (sub-agents' steps included, told apart by `runId`/`parentRunId`). */
export interface TrajectoryStep {
 step:number;role:'user'|'assistant'|'tool';type:'message'|'tool_call'|'tool_result'|'thinking';name?:string;args?:unknown;result?:string;isError?:boolean;
 tokens?:number;reply?:Reply;external?:ExternalToolReply;reportedReply?:ReportedReply;ts:string;runId:string;parentRunId:string|null;agent:'main'|'coding'|'task';
}
/** Secret-looking keys and values are masked with the rule that masks MCP approval arguments (maskArgs). */
function maskedArgs(args:unknown):unknown{
 const text=maskArgs(args,[],4000);
 try{return JSON.parse(text);}catch{return text;}
}
const maskedText=(value:string,max:number)=>{const masked=maskArgs(clip(value,max),[],max+200);try{const parsed=JSON.parse(masked);return typeof parsed==='string'?parsed:masked;}catch{return masked;}};
/** The conversation as ordered steps (prompt, reasoning, tool calls and results, answers), the runs of sub-agents interleaved by time. */
export function trajectorySteps({runs,events}:ExportInput):TrajectoryStep[]{
 const byRun=new Map(runs.map(run=>[run.id,run]));
 const lines:Omit<TrajectoryStep,'step'>[]=[],closed=new Set<Omit<TrajectoryStep,'step'>>(),tokens=new Map<string,number>(),open=new Map<string,Omit<TrajectoryStep,'step'>>();
 const replies=new Map<string,Reply>();
 const base=(runId:string,ts:string)=>{const run=byRun.get(runId);return {ts,runId,parentRunId:run?.parentRunId??null,agent:run?.role??'main'} as const;};
 type Timed={at:number;order:number;line:()=>void};
 const timeline:Timed[]=[];
 // Prompts are not events: each run's prompt is the first step of its work.
 runs.forEach((run,index)=>timeline.push({at:Date.parse(run.createdAt),order:index-runs.length,line:()=>lines.push({role:'user',type:'message',result:maskedText(run.prompt,4000),...base(run.id,run.createdAt)})}));
 for(const event of events){
  if(!byRun.has(event.runId))continue;
  const payload=event.payload,ts=event.at;
  timeline.push({at:Date.parse(ts),order:event.seq,line:()=>{
   switch(event.type){
    case 'run.usage':{const {data:reply}=ModelReply.safeParse(payload.reply);if(reply)replies.set(event.runId,reply);else replies.delete(event.runId);if(typeof payload.totalTokens==='number')tokens.set(event.runId,payload.totalTokens);break;}
    case 'run.steered':if(typeof payload.text==='string')lines.push({role:'user',type:'message',result:maskedText(payload.text,4000),...base(event.runId,ts)});break;
    case 'message.thinking':{
     const last=lines.at(-1),text=typeof payload.text==='string'?payload.text:'';
     if(last?.type==='thinking'&&last.runId===event.runId&&!closed.has(last))last.result=maskedText((last.result??'')+text,4000);
     else lines.push({role:'assistant',type:'thinking',result:payload.redacted===true&&!text.trim()?thinkingHidden:maskedText(text,4000),...base(event.runId,ts)});
     if(payload.final===true&&lines.at(-1)?.type==='thinking')closed.add(lines.at(-1)!); // closed: later thinking starts a new line
     break;
    }
    case 'message.final':case 'message.interim':if(typeof payload.text==='string'){const total=tokens.get(event.runId),reported=ReportedReply.safeParse(payload.reportedReply).data;lines.push({role:'assistant',type:'message',result:maskedText(payload.text,8000),...reported?{reportedReply:reported}:{},...replies.has(event.runId)?{reply:replies.get(event.runId)}:{},...total!==undefined?{tokens:total}:{},...base(event.runId,ts)});}break;
    case 'tool.start':{
     const line:Omit<TrajectoryStep,'step'>={role:'assistant',type:'tool_call',name:String(payload.name),args:maskedArgs(payload.input),...base(event.runId,ts)};
     open.set(String(payload.toolCallId),line);lines.push(line);break;
    }
    case 'tool.result':{
     const call=open.get(String(payload.toolCallId));
     const external=externalToolReply(payload);
     lines.push({role:'tool',type:'tool_result',name:String(payload.name??call?.name??''),result:maskedText(typeof payload.summary==='string'?payload.summary:'',400),isError:payload.isError===true||payload.externalFailed===true,...external?{external}:{},...base(event.runId,ts)});
     break;
    }
   }
  }});
 }
 timeline.sort((a,b)=>a.at-b.at||a.order-b.order);
 for(const item of timeline)item.line();
 return lines.map((line,index)=>({step:index+1,...line}));
}
/** JSON Lines: one step per line, for replaying or training on how the agent worked. */
export function exportTrajectory(input:ExportInput){
 const steps=trajectorySteps(input);
 return steps.map(step=>JSON.stringify(step)).join('\n')+(steps.length?'\n':'');
}

function markdownTurn(turn:Turn,depth:number):string[]{
 const {run}=turn,hash='#'.repeat(Math.min(depth+2,6)),lines:string[]=[];
 lines.push(hash+' '+(depth===0?run.wake?wakeLine(run.wake):'소유자':'하위 작업')+' · '+when(run.createdAt),'',...run.prompt.split('\n').map(line=>'> '+line),'');
 lines.push(hash+'# '+roleNames[run.role]+' · '+meta(run),'');
 for(const step of turn.steps){
  if(step.kind==='say')lines.push(step.text,'');
  else if(step.kind==='owner')lines.push('> **중간 지시** '+step.text.split('\n').join('\n> '),'');
  else if(step.kind==='note')lines.push(step.text.split('\n').map(line=>step.external?'> '+escapeHtml(line):'_'+line.trim()+'_').join('  \n'),'');
  else if(step.kind==='think'){if(step.hidden||step.text.trim())lines.push('<details><summary>💭 생각</summary>','',...(step.hidden?thinkingHidden:step.text.trim()).split('\n').map(line=>'> '+line),'','</details>','');}
  else lines.push('- `'+(toolNames[step.name]??step.name)+'`'+(step.detail?' '+'`'+step.detail.replace(/`/g,"'")+'`':'')+(step.state==='failed'?' — 실패':'')+(step.summary&&step.state==='failed'?'\n  > '+clip(step.summary.replace(/\s+/g,' '),300):''));
 }
 if(turn.todos)lines.push('','**할 일**',...turn.todos.map(todo=>'- '+todoMarks[todo.status]+' '+todo.content),'');
 if(run.state==='failed'||run.state==='interrupted')lines.push('> **'+stateNames[run.state]+'** '+(run.errorMessage??''),'');
 for(const child of turn.children)lines.push(...markdownTurn(child,depth+1));
 return lines;
}
export function exportMarkdown(input:ExportInput){
 const turns=buildTurns(input);
 return ['# '+input.session.title,'',`- 채널: ${input.session.channel}`,`- 시작: ${when(input.session.createdAt)}`,`- 내보낸 시각: ${when(new Date().toISOString())}`,'',...turns.flatMap(turn=>markdownTurn(turn,0))].join('\n').replace(/\n{3,}/g,'\n\n')+'\n';
}

const escapeHtml=(value:string)=>value.replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]!));
function htmlTurn(turn:Turn,depth:number):string{
 const {run}=turn;
 const steps=turn.steps.map(step=>{
  if(step.kind==='say')return `<div class="say">${escapeHtml(step.text)}</div>`;
  if(step.kind==='owner')return `<div class="owner steer"><b>중간 지시</b> ${escapeHtml(step.text)}</div>`;
  if(step.kind==='note')return `<p class="note">${escapeHtml(step.text)}</p>`;
  if(step.kind==='think')return step.hidden||step.text.trim()?`<details class="think"><summary>💭 생각</summary><blockquote>${escapeHtml(step.hidden?thinkingHidden:step.text.trim())}</blockquote></details>`:'';
  return `<div class="tool" data-state="${step.state}"><b>${escapeHtml(toolNames[step.name]??step.name)}</b>${step.detail?` <code>${escapeHtml(step.detail)}</code>`:''}${step.state==='failed'?' <span class="bad">실패</span>':''}${step.state==='failed'&&step.summary?`<pre>${escapeHtml(clip(step.summary,600))}</pre>`:''}</div>`;
 }).join('\n');
 const todos=turn.todos?`<div class="todos"><b>할 일</b><ul>${turn.todos.map(todo=>`<li data-status="${todo.status}">${todo.status==='completed'?'☑':todo.status==='in_progress'?'◐':'☐'} ${escapeHtml(todo.content)}</li>`).join('')}</ul></div>`:'';
 const failure=run.state==='failed'||run.state==='interrupted'?`<p class="fail"><b>${stateNames[run.state]}</b> ${escapeHtml(run.errorMessage??'')}</p>`:'';
 return `<section class="turn" data-depth="${depth}">
<div class="owner"><header><b>${depth===0?run.wake?escapeHtml(wakeLine(run.wake)):'소유자':'하위 작업'}</b><time>${escapeHtml(when(run.createdAt))}</time></header>${escapeHtml(run.prompt)}</div>
<div class="agent"><header><b>${escapeHtml(roleNames[run.role])}</b><small>${escapeHtml(meta(run))}</small></header>
${steps}${todos}${failure}</div>
${turn.children.map(child=>htmlTurn(child,depth+1)).join('\n')}
</section>`;
}
/** One self-contained page: no script, no link, no external file. It is also what the PDF is printed from. */
export function exportHtml(input:ExportInput){
 const turns=buildTurns(input);
 return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(input.session.title)}</title>
<style>
:root{color-scheme:light}
body{margin:0;background:#f5f7fa;color:#1d2733;font:15px/1.6 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Noto Sans KR","Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 20px 64px}
h1{margin:0 0 6px;font-size:24px}
.meta{margin:0 0 28px;color:#6b7785;font-size:13px}
.turn{margin:0 0 26px}
.turn[data-depth="1"],.turn[data-depth="2"]{margin:12px 0 0 22px;padding-left:14px;border-left:3px solid #d3dde8}
.owner{padding:10px 14px;border-radius:12px;background:#e8f0fe;white-space:pre-wrap;word-break:break-word}
.owner header,.agent header{display:flex;gap:10px;align-items:baseline;margin-bottom:2px;font-size:13px}
.owner time,.agent small{color:#6b7785;font-size:12px}
.agent{margin-top:10px;padding:10px 14px;border:1px solid #dfe4ea;border-radius:12px;background:#fff}
.say{margin:8px 0;white-space:pre-wrap;word-break:break-word}
.steer{margin:8px 0;background:#eef6ee}
.tool{margin:4px 0;padding:3px 8px;border-radius:6px;background:#f1f4f7;font-size:13px;color:#3b4652}
.tool code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}
.tool[data-state="failed"]{background:#fdecec}
.tool pre{margin:4px 0 0;white-space:pre-wrap;font:12px ui-monospace,Menlo,monospace}
.bad,.fail{color:#a12c2c}
.think{margin:6px 0;color:#4f5b68;font-size:13px}
.think summary{cursor:pointer;color:#4f5b68}
.think blockquote{margin:4px 0 0;padding:4px 10px;border-left:3px solid #c9d3de;white-space:pre-wrap;overflow-wrap:anywhere}
.note{margin:6px 0;color:#5b6775;font-size:12px;font-style:italic;white-space:pre-wrap;overflow-wrap:anywhere}
.todos{margin:10px 0 0;padding:8px 12px;border:1px solid #d3dde8;border-radius:8px;background:#fafcfe;font-size:13.5px}
.todos ul{margin:4px 0 0;padding:0;list-style:none}
.todos li[data-status="in_progress"]{font-weight:600}
@media print{body{background:#fff}main{max-width:none;padding:0}.turn,.agent,.owner{break-inside:auto}.tool{break-inside:avoid}}
</style></head><body><main>
<h1>${escapeHtml(input.session.title)}</h1>
<p class="meta">${escapeHtml(input.session.channel)} · 시작 ${escapeHtml(when(input.session.createdAt))} · 내보낸 시각 ${escapeHtml(when(new Date().toISOString()))}</p>
${turns.map(turn=>htmlTurn(turn,0)).join('\n')}
</main></body></html>
`;
}

let printing:Promise<unknown>=Promise.resolve();
/**
 * Prints the page to PDF with Chrome (through Playwright), so fonts, wrapping and Korean text are the browser's own.
 * The page runs without JavaScript and without network access; only one print runs at a time.
 */
export function exportPdf(html:string):Promise<Buffer>{
 const job=printing.catch(()=>undefined).then(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true}).catch(()=>{throw new AppError('service_unavailable','PDF를 만들 Chrome을 이 컴퓨터에서 찾지 못했습니다. Google Chrome을 설치하거나 HTML로 내보내 인쇄하세요.',503);});
  try{
   const context=await browser.newContext({javaScriptEnabled:false}),page=await context.newPage();
   await page.route('**/*',route=>route.request().url().startsWith('data:')||route.request().url()==='about:blank'?route.continue():route.abort());
   await page.setContent(html,{waitUntil:'load',timeout:30_000});
   return Buffer.from(await page.pdf({format:'A4',printBackground:true,margin:{top:'16mm',bottom:'16mm',left:'14mm',right:'14mm'}}));
  }finally{await browser.close().catch(()=>undefined);}
 });
 printing=job;
 return job;
}

const types={trajectory:'application/x-ndjson; charset=utf-8',md:'text/markdown; charset=utf-8',json:'application/json; charset=utf-8',html:'text/html; charset=utf-8',pdf:'application/pdf'} as const;
export async function exportConversation(input:ExportInput,format:ExportFormat):Promise<{body:Buffer;contentType:string;filename:string}>{
 const stamp=new Date().toISOString().slice(0,10).replace(/-/g,''),base=(input.session.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim().slice(0,60)||'chat')+'-'+stamp;
 input=redactExportAccounts(input);
 const body=format==='trajectory'?Buffer.from(exportTrajectory(input)):format==='json'?Buffer.from(exportJson(input)):format==='md'?Buffer.from(exportMarkdown(input)):format==='html'?Buffer.from(exportHtml(input)):await exportPdf(exportHtml(input));
 return {body,contentType:types[format],filename:base+(format==='trajectory'?'.trajectory.jsonl':'.'+format)};
}
