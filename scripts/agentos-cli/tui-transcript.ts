import {wakeIcons,wakeLine} from '@agent-os/contracts/native-wake';
import {externalToolHeading} from '@agent-os/contracts/native-reply';
import {ui} from './tui-style.ts';
import {NativeQuestion} from '@agent-os/contracts/native-agent';
import {shortDuration,thinkingHidden,toolBrief,toolOutcome} from '@agent-os/contracts/native-activity';
import {latestTodos,runStateText,runSummary,type ChatItem,type ChatModel,type ChatRun} from './chat-model.ts';
import {renderMarkdown,wrapSpans} from './tui-markdown.ts';
import {clip,textWidth,type Paint,type Tone} from './text.ts';

/*
 * The agent TUI's transcript (docs/tui.md), the layout Claude Code and omp share: the owner's prompt after `›`, the assistant's text as
 * Markdown after `●`, every tool call folded to ONE line (state bullet · name · key argument · time → outcome) that Ctrl+O unfolds into
 * its input and result, repeated calls of one tool grouped ("● 파일 읽기 ×3"), a sub-agent as one line with its summary under `⎿`,
 * thinking hidden unless Ctrl+T. Pure: ChatModel → rows. (The lines around the input: tui-composer.ts.)
 */

export type Tool=Extract<ChatItem,{kind:'tool'}>;
/** A local answer (a side command, /status …) shown in the transcript after the run it followed, as Claude Code prints command output. */
export interface Aside {afterRuns:number;text:string;tone?:Tone|undefined;
 /** Rows already laid out (a status table): shown as they are, cut at the width, instead of `text` as Markdown. */
 rows?:readonly string[]|undefined}
export interface TranscriptOptions {tailRows?:number|undefined;width:number;paint:Paint;showThinking:boolean;expandTools:boolean;now?:number|undefined;asides?:readonly Aside[]|undefined}

const groupable=(item:ChatItem):item is Tool=>item.kind==='tool'&&!item.external&&item.state==='done'&&!['ask_user','todo_write','spawn_agent'].includes(item.name);
const bulletTone=(state:Tool['state']):Tone=>state==='failed'?'error':state==='running'?'accent':'ok';

/** One tool call folded to one line: "● 명령 실행 ls -la · 1초 → exit 0". */
export function toolHead(item:Tool,width:number,paint:Paint,indent=''):string{
 if(item.external)return indent+paint(bulletTone(item.state),ui('● '))+paint('muted',clip(externalToolHeading(item.external,item.state,item.durationMs),Math.max(8,width-textWidth(indent)-2)));
 const brief=toolBrief(item.name,item.input,{max:Math.max(20,width)});
 const duration=item.durationMs!==null&&item.durationMs!==undefined&&item.state!=='running'?shortDuration(item.durationMs):'';
 const outcome=item.state==='running'?ui('…'):toolOutcome(item.name,item.summary,item.state==='failed',item.exitCode,60);
 const room=Math.max(10,width-textWidth(indent)-2);
 const name=clip(brief.name,Math.min(30,room));
 const tail=[duration,outcome?ui('→ ')+outcome:''].filter(Boolean).join(' ');
 const argRoom=Math.max(0,room-textWidth(name)-1-(tail?textWidth(tail)+3:0));
 const arg=brief.arg&&argRoom>4?' '+clip(brief.arg,argRoom):'';
 return indent+paint(bulletTone(item.state),ui('● '))+paint('bold',name)+paint('muted',arg+(tail?ui(' · ')+tail:''));
}
/** The unfolded part of a call (Ctrl+O): its input and its result summary under ⎿, at most `limit` rows each. */
function toolBody(item:Tool,width:number,paint:Paint,indent:string,limit=12):string[]{
 const out:string[]=[],lead=indent+'  ';
 const input=typeof item.input==='string'?item.input:item.input===undefined?'':JSON.stringify(item.input,null,2);
 const command=item.input&&typeof item.input==='object'&&typeof (item.input as {command?:unknown}).command==='string'?(item.input as {command:string}).command:null;
 const shown=(command??input).split('\n');
 const rows=(text:string[],tone:Tone)=>{
  const taken=text.slice(0,limit);
  taken.forEach((line,index)=>out.push(lead+paint('muted',index===0?ui('⎿ '):'  ')+paint(tone,clip(line,Math.max(8,width-textWidth(lead)-2)))));
  if(text.length>limit)out.push(lead+paint('muted',ui('  … ')+(text.length-limit)+'줄 더'));
 };
 if(shown.join('').trim())rows(shown,'muted');
 const summary=(item.summary??'').trim();
 if(summary)rows(summary.split('\n'),item.state==='failed'?'error':'muted');
 return out;
}

/** The whole conversation as rows of at most `width` columns. */
export function renderTranscript(model:ChatModel,options:TranscriptOptions):string[]{
 const {paint}=options,width=Math.max(20,options.width),out:string[]=[];
 const ids=new Set<string>(),byParent=new Map<string,ChatRun[]>();
 for(const run of model.runs){ids.add(run.id);if(run.parentRunId!==null){const siblings=byParent.get(run.parentRunId);if(siblings)siblings.push(run);else byParent.set(run.parentRunId,[run]);}}
 const children=(id:string)=>byParent.get(id)??[];
 const shownChildren=new Set<string>();
 const gap=()=>{if(out.length&&out.at(-1)!=='')out.push('');};
 const text=(value:string,tone:Tone|undefined,indent:string,bullet?:string)=>{
  const rows=renderMarkdown(value,width,paint,indent+'  ');
  if(rows.length&&bullet!==undefined)rows[0]=indent+bullet+rows[0]!.slice(indent.length+2);
  out.push(...(tone?rows.map(row=>paint(tone,row)):rows));
 };
 const prompt=(value:string,sender:string|null|undefined,indent:string,note='')=>{
  const lines=value.split('\n');
  lines.forEach((line,index)=>out.push(...wrapSpans([{text:(index===0&&sender?sender+': ':'')+line,tones:['bold']},...index===lines.length-1&&note?[{text:note,tones:['muted'] as Tone[]}]:[]],width,paint,{first:indent+(index===0?paint('accent',ui('› ')):'  '),rest:indent+'  '})));
 };
 const child=(run:ChatRun,indent:string)=>{
  shownChildren.add(run.id);
  const state=runStateText(run.state),working=run.state==='running'||run.state==='queued';
  const head=ui('⎇ 하위 에이전트 ')+run.role+ui(' · ')+state;
  out.push(indent+paint(working?'accent':run.state==='succeeded'?'ok':run.state==='failed'?'error':'muted',ui('● '))+paint('bold',clip(head,width-indent.length-4))+paint('muted',run.prompt?ui(' — ')+clip(run.prompt.replace(/\s+/g,' '),Math.max(4,width-textWidth(indent)-textWidth(head)-6)):''));
  const summary=runSummary(run,options.now);
  const last=[...run.items].reverse().find((item):item is Tool=>item.kind==='tool');
  const detail=[summary,last&&working?'지금: '+toolBrief(last.name,last.input,{max:40}).name+' '+toolBrief(last.name,last.input,{max:40}).arg:''].filter(Boolean).join(ui(' · '));
  if(detail)out.push(indent+'  '+paint('muted',ui('⎿ ')+clip(detail,Math.max(8,width-textWidth(indent)-4))));
  if(options.expandTools)items(run,indent+ui('  │ '),false);
  for(const grand of children(run.id))if(!shownChildren.has(grand.id))child(grand,indent+'  ');
 };
 const items=(run:ChatRun,indent:string,main:boolean)=>{
  const list=run.items;
  for(let index=0;index<list.length;index++){
   const item=list[index]!;
   switch(item.kind){
    case 'owner':gap();prompt(item.text,item.sender,indent,' (작업 중 전달)');break;
    case 'text':
     if(main){gap();text(item.text,undefined,indent,paint('muted',ui('● ')));}
     else out.push(indent+paint('muted',ui('↳ ')+clip(item.text.replace(/\s+/g,' '),Math.max(8,width-textWidth(indent)-2))));
     break;
    case 'thinking':
     if(item.hidden){if(options.showThinking)out.push(indent+paint('muted',ui('∴ ')+thinkingHidden));break;}
     if(!item.text.trim())break;
     if(options.showThinking){gap();out.push(...renderMarkdown(item.text.trim(),width,paint,indent+ui('┊ ')).map(row=>paint('muted',row)));}
     else if(item.live&&main)out.push(indent+paint('muted',ui('∴ 생각 중… (Ctrl+T 생각 보기)')));
     break;
    case 'tool':{
     if(item.name==='todo_write'&&item.state!=='failed')break;
     if(item.name==='ask_user'&&item.state==='done'){const asked=NativeQuestion.safeParse(item.input);if(asked.success){out.push(indent+paint('accent','? ')+paint('bold',clip(asked.data.question,Math.max(8,width-textWidth(indent)-2))));break;}}
     // Repeated calls of one tool fold into one line ("● 파일 읽기 ×3 · a.ts, b.ts"), as Claude Code's "Read 3 files".
     if(!options.expandTools&&groupable(item)){
      let end=index+1;
      while(end<list.length&&groupable(list[end]!)&&(list[end] as Tool).name===item.name)end++;
      if(end-index>=3){
       const group=list.slice(index,end) as Tool[],brief=toolBrief(item.name,item.input,{max:40});
       const args=group.map(call=>toolBrief(call.name,call.input,{max:40}).arg).filter(Boolean).join(', ');
       const head=brief.name+ui(' ×')+group.length;
       if(main)gap();
       out.push(indent+paint('ok',ui('● '))+paint('bold',head)+paint('muted',args?ui(' · ')+clip(args,Math.max(4,width-textWidth(indent)-textWidth(head)-5)):''));
       index=end-1;
       break;
      }
     }
     // One empty row between calls of the conversation itself; a sub-agent's unfolded calls stay close together.
     if(main)gap();
     out.push(toolHead(item,width,paint,indent));
     if(options.expandTools||item.state==='failed')out.push(...toolBody(item.external?{...item,input:undefined}:item,width,paint,indent,options.expandTools?12:2));
     if(item.name==='spawn_agent')for(const sub of children(run.id))if(!shownChildren.has(sub.id)){child(sub,indent+'  ');break;}
     break;
    }
    case 'notice':if(item.brief!==null)for(const row of wrapSpans([{text:item.brief??item.text,tones:[item.tone]}],width,paint,{first:indent+'  ',rest:indent+'  '}))out.push(row);break;
   }
  }
  for(const sub of children(run.id))if(!shownChildren.has(sub.id))child(sub,indent+'  ');
  if(run.streaming.trim()){gap();text(run.streaming,undefined,indent,paint('muted',ui('● ')));}
  if(main&&(run.state==='failed'||run.state==='interrupted'||run.state==='cancelled'))out.push(indent+paint('warn',ui('⚠ ')+runStateText(run.state)+(run.errorMessage?': '+clip(run.errorMessage,Math.max(8,width-20)):'')+ui(' — F5 또는 /continue 로 이어서 진행')));
 };
 const mains=model.runs.filter(run=>run.parentRunId===null||!ids.has(run.parentRunId));
 // When following output, skip only entire older turns. Each nonempty prompt (or orphan child)
 // guarantees at least one visible row; one extra row covers a gap at the boundary.
 let start=0;
 if(options.tailRows){let guaranteed=0;for(let i=mains.length-1;i>=0;i--){if(mains[i]!.prompt||mains[i]!.parentRunId!==null)guaranteed++;if(guaranteed>options.tailRows){start=i;break;}}}
 if(!start&&model.truncated)out.push(paint('muted','(앞부분 기록은 생략되었습니다)'));
 const asides=(options.asides??[]).filter(aside=>!start||aside.afterRuns>start);
 const flushAsides=(count:number)=>{
  while(asides.length&&asides[0]!.afterRuns<=count){const aside=asides.shift()!;gap();const rows=aside.rows?aside.rows.map(row=>'  '+clip(row,width-2)):renderMarkdown(aside.text,width,paint,'  ');out.push(...rows.map((row,index)=>paint(aside.tone??'muted',index===0?ui('⎿ ')+row.slice(2):row)));}
 };
 flushAsides(0);
 mains.slice(start).forEach((run,offset)=>{
  const index=start+offset;
  if(run.parentRunId!==null){child(run,'');flushAsides(index+1);return;}
  // AgentOS's own notice is one line saying why it goes on, never a message of the owner's.
  if(run.wake&&(run.prompt||run.finalText?.startsWith('[AgentOS]'))){gap();out.push(paint('muted',clip(ui(wakeIcons[run.wake.kind]+' ')+wakeLine(run.wake),width)));}
  else if(run.prompt){gap();prompt(run.prompt,run.sender,'');}
  items(run,'',true);
  flushAsides(index+1);
 });
 flushAsides(Number.POSITIVE_INFINITY);
 return out;
}

/** The todo list of the conversation for the dock while it works: "☐ 할 일" rows, the one in progress highlighted. */
export function todoRows(model:ChatModel,width:number,paint:Paint,limit=6):string[]{
 const todos=latestTodos(model);
 if(!todos||!todos.todos.length||todos.todos.every(todo=>todo.status==='completed'))return [];
 const rows=todos.todos.map(todo=>{
  const mark=todo.status==='completed'?ui('☑ '):todo.status==='in_progress'?ui('▸ '):ui('☐ ');
  const line=clip(mark+todo.content,width-2);
  return '  '+(todo.status==='completed'?paint('muted',line):todo.status==='in_progress'?paint('bold',line):line);
 });
 const current=Math.max(0,todos.todos.findIndex(todo=>todo.status==='in_progress'));
 const start=Math.max(0,Math.min(current-1,rows.length-limit));
 return rows.slice(start,start+limit);
}
