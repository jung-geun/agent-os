import {isSideCommand,NativeQuestion,NativeTodo,NativeTodoList,parseNativeCommand,type NativeCommandName,type NativeOrigin,type NativeRole,type NativeRunState} from '@agent-os/contracts/native-agent';
import type {ExternalStep,ReplyStretch,ArtifactStep,CompactionStep,NoticeStep,OwnerStep,RunView,TextStep,ThinkingStep,TimelineStep,ToolStep} from './task-console-model.ts';
import {toolBrief,toolNames,type ToolBriefOptions} from '@agent-os/contracts/native-activity';

import {fencedTable,tableAt,type Table,type TableAlign} from '@agent-os/contracts/markdown-table';
const tableBlock=(table:Table,inline:(text:string)=>Inline[]):Block=>({type:'table',align:table.align,header:table.header.map(inline),rows:table.rows.map(row=>row.map(inline))});

export type Inline=
 |{type:'text';text:string}
 |{type:'code';text:string}
 |{type:'strong';children:Inline[]}
 /** Only with `emphasis` (documents of the artifact windows); the chat leaves single stars as they are. */
 |{type:'em';children:Inline[]}
 |{type:'link';href:string;text:string};
export type Block=
 |{type:'paragraph';inline:Inline[]}
 |{type:'heading';level:1|2|3|4;inline:Inline[]}
 |{type:'list';ordered:boolean;items:Inline[][]}
 |{type:'quote';inline:Inline[]}
 |{type:'code';language:string;text:string}
 |{type:'rule'}
 |{type:'table';align:TableAlign[];header:Inline[][];rows:Inline[][][]};

const inlinePattern=/`([^`\n]+)`|\*\*([^*\n]+?)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]+)/g;
const emphasisPattern=/`([^`\n]+)`|\*\*\*([^*\n]+?)\*\*\*(?!\*)|\*\*((?:[^*\n]|\*[^*\n]+\*(?!\*))+?)\*\*|(?<![*\p{L}\p{N}])\*(?![\s*])([^*\n]+?)(?<!\s)\*(?!\*)|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>)\]]+)/gu;
/** As parseInline, with *italic* and ***both***. */
function parseEmphasis(source:string):Inline[]{
 const out:Inline[]=[];
 let last=0;
 for(const match of source.matchAll(emphasisPattern)){
  if(match.index>last)out.push({type:'text',text:source.slice(last,match.index)});
  const [whole,code,both,strong,em]=match;
  if(both)out.push({type:'strong',children:[{type:'em',children:parseEmphasis(both)}]});
  else if(strong)out.push({type:'strong',children:parseEmphasis(strong)});
  else if(em)out.push({type:'em',children:parseEmphasis(em)});
  else if(code)out.push({type:'code',text:code});
  else out.push(...parseInline(whole));
  last=match.index+whole.length;
 }
 if(last<source.length)out.push({type:'text',text:source.slice(last)});
 return out;
}
/** Inline code, bold and http(s) links. Anything else stays text, so model output can never inject markup. */
export function parseInline(source:string):Inline[]{
 const out:Inline[]=[];
 let last=0;
 for(const match of source.matchAll(inlinePattern)){
  if(match.index>last)out.push({type:'text',text:source.slice(last,match.index)});
  const [whole,code,strong,label,href,bare]=match;
  if(code!==undefined)out.push({type:'code',text:code});
  else if(strong!==undefined)out.push({type:'strong',children:parseInline(strong)});
  else if(label!==undefined&&href!==undefined)out.push({type:'link',href,text:label});
  else if(bare!==undefined){
   // Trailing sentence punctuation belongs to the sentence, not the address.
   const trimmed=bare.replace(/[.,;:!?]+$/,'');
   out.push({type:'link',href:trimmed,text:trimmed});
   if(trimmed.length<bare.length)out.push({type:'text',text:bare.slice(trimmed.length)});
  }
  last=match.index+whole.length;
 }
 if(last<source.length)out.push({type:'text',text:source.slice(last)});
 return out;
}

const heading=/^(#{1,4})\s+(.+?)\s*#*\s*$/;
const bullet=/^\s*[-*+]\s+(.*)$/;
const numbered=/^\s*\d+[.)]\s+(.*)$/;
const rule=/^\s*([-*_])(\s*\1){2,}\s*$/;
/** The Markdown models usually write: headings, lists, quotes, fenced code, paragraphs. Pipe tables (also alone in a code block) become table blocks; a table still streaming stays aligned plain text. */
/** `emphasis` also reads *italic*. `ends` receives, for each block, the line (from 0, exclusive) where its source ends. */
export function parseMarkdown(source:string,{emphasis=false,ends}:{emphasis?:boolean;ends?:number[]}={}):Block[]{
 const inline=emphasis?parseEmphasis:parseInline;
 const lines=source.replace(/\r\n?/g,'\n').split('\n'),blocks:Block[]=[];
 let i=0;
 while(i<lines.length){
  if(ends&&ends.length<blocks.length)ends.push(i);
  const line=lines[i]!;
  const fence=/^\s*```\s*([\w+-]*)\s*$/.exec(line);
  if(fence){
   const body:string[]=[];
   i++;
   while(i<lines.length&&!/^\s*```\s*$/.test(lines[i]!))body.push(lines[i++]!);
   // A block that is not closed yet is still streaming: it stays code until its end fence arrives.
   const closed=i<lines.length;
   i++;
   const table=closed?fencedTable(body.join('\n'),fence[1]??''):null;
   blocks.push(table?tableBlock(table,inline):{type:'code',language:fence[1]??'',text:body.join('\n')});
   continue;
  }
  if(!line.trim()){i++;continue;}
  const head=heading.exec(line);
  if(head){blocks.push({type:'heading',level:head[1]!.length as 1|2|3|4,inline:inline(head[2]!)});i++;continue;}
  if(rule.test(line)){blocks.push({type:'rule'});i++;continue;}
  const found=tableAt(lines,i);
  if(found){blocks.push(tableBlock(found.table,inline));i=found.end;continue;}
  if(/^\s*\|/.test(line)){
   const rows:string[]=[];
   while(i<lines.length&&/^\s*\|/.test(lines[i]!))rows.push(lines[i++]!);
   blocks.push({type:'code',language:'',text:rows.join('\n')});
   continue;
  }
  const list=bullet.test(line)?bullet:numbered.test(line)?numbered:undefined;
  if(list){
   const items:Inline[][]=[];
   while(i<lines.length&&list.test(lines[i]!)){
    let item=list.exec(lines[i]!)![1]!;
    i++;
    // An indented continuation line belongs to the item above it.
    while(i<lines.length&&/^\s{2,}\S/.test(lines[i]!)&&!bullet.test(lines[i]!)&&!numbered.test(lines[i]!))item+=' '+lines[i++]!.trim();
    items.push(inline(item));
   }
   blocks.push({type:'list',ordered:list===numbered,items});
   continue;
  }
  if(/^\s*>/.test(line)){
   const quoted:string[]=[];
   while(i<lines.length&&/^\s*>/.test(lines[i]!))quoted.push(lines[i++]!.replace(/^\s*>\s?/,''));
   blocks.push({type:'quote',inline:inline(quoted.join('\n'))});
   continue;
  }
  const paragraph:string[]=[];
  while(i<lines.length&&lines[i]!.trim()&&!heading.test(lines[i]!)&&!rule.test(lines[i]!)&&!/^\s*```/.test(lines[i]!)&&!bullet.test(lines[i]!)&&!numbered.test(lines[i]!)&&!/^\s*[>|]/.test(lines[i]!)&&!(paragraph.length&&tableAt(lines,i)))paragraph.push(lines[i++]!);
  blocks.push({type:'paragraph',inline:inline(paragraph.join('\n'))});
 }
 if(ends&&ends.length<blocks.length)ends.push(Math.min(i,lines.length));
 return blocks;
}

/** Markdown flattened to one readable line, for a list preview. */
export function plainText(markdown:string):string{
 return markdown
  .replace(/```[\w+-]*\n?/g,' ').replace(/^\s*#{1,6}\s+/gm,'').replace(/^\s*>\s?/gm,'').replace(/^\s*[-*+]\s+/gm,'')
  .replace(/\[([^\]\n]+)\]\(https?:[^)\s]+\)/g,'$1').replace(/\*\*([^*\n]+)\*\*/g,'$1').replace(/`([^`\n]+)`/g,'$1')
  .replace(/\s+/g,' ').trim();
}

const toolVerbs:Record<string,string>={
 exec:'명령 실행',read_file:'파일 읽기',write_file:'파일 쓰기',edit_file:'파일 수정',list_dir:'폴더 보기',browser:'브라우저',
 ask_user:'질문',todo_write:'세션 TODO 갱신',project_todo:'프로젝트 TODO',spawn_agent:'하위 에이전트 시작',wait_agent:'하위 에이전트 대기',list_agents:'하위 에이전트 목록',cancel_agent:'하위 에이전트 취소',task_graph:'작업 그래프',
 context_compact:'컨텍스트 압축',run_retry:'재시도',
};
const clip=(value:string,max:number)=>{const line=value.split('\n').find(part=>part.trim())?.trim()??'';return line.length>max?line.slice(0,max-1)+'…':line;};
/** One line saying what a tool call does, taken from its input. `childTitle` names the children wait_agent and cancel_agent act on. */
export function toolLabel(step:Pick<ToolStep,'name'|'input'|'source'>,options:Pick<ToolBriefOptions,'childTitle'>={}):{verb:string;detail:string}{
 if(step.source==='antigravity-cli')return {verb:step.name,detail:typeof step.input==='string'?clip(step.input,140):''};
 const input=typeof step.input==='object'&&step.input!==null?step.input as Record<string,unknown>:{};
 const text=(key:string)=>typeof input[key]==='string'?input[key]:'';
 let detail='';
 switch(step.name){
  case 'exec':detail=clip(text('command'),140);break;
  case 'read_file':case 'write_file':case 'edit_file':case 'list_dir':detail=clip(text('path'),140);break;
  case 'spawn_agent':detail=[text('role'),clip(text('task'),110)].filter(Boolean).join(' · ');break;
  case 'browser':detail=[text('action'),clip(text('url'),110)].filter(Boolean).join(' · ');break;
  case 'ask_user':detail=clip(text('question'),140);break;
  // The rest (wait_agent's children by title, the memory query, the upgrade action …) as every view names them.
  default:detail=toolBrief(step.name,step.input,{...options,max:140}).arg;
 }
 return {verb:toolVerbs[step.name]??toolNames[step.name]??step.name,detail};
}

/** A work group's steps: tool calls, with the reasoning that led to them in between. */
export type WorkStep=ToolStep|ThinkingStep;
export type ChatItem={kind:'reply';step:ReplyStretch}|{kind:'external';step:ExternalStep}|{kind:'notice';step:NoticeStep}|{kind:'artifact';step:ArtifactStep}|{kind:'say';step:TextStep}|{kind:'steer';step:OwnerStep}|{kind:'compaction';step:CompactionStep}|{kind:'work';id:string;steps:WorkStep[]}|{kind:'ask';step:ToolStep;question:NativeQuestion};
/** The question an `ask_user` step put to the owner, or null when its input is not a question the console can show. */
export function stepQuestion(step:ToolStep):NativeQuestion|null{
 // Only a question that was put to the owner: a running call may still be refused, and a refused one stays an ordinary step.
 if(step.name!=='ask_user'||step.state!=='done')return null;
 const parsed=NativeQuestion.safeParse(step.input);
 return parsed.success?parsed.data:null;
}
/** Consecutive tool calls form one collapsible work group; what the agent says stays a message of its own, and so does a question. */
export function chatItems(timeline:readonly TimelineStep[]):ChatItem[]{
 const items:ChatItem[]=[];
 // An artifact saved several times in one run is one card, where its newest version was saved.
 const newest=new Map(timeline.flatMap(step=>step.kind==='artifact'?[[step.saved.artifactId,step.id] as const]:[]));
 for(const step of timeline){
  if(step.kind==='artifact'){if(newest.get(step.saved.artifactId)===step.id)items.push({kind:'artifact',step});continue;}
  if(step.kind==='reply'||step.kind==='external'){items.push(step.kind==='reply'?{kind:'reply',step}:{kind:'external',step});continue;}
  if(step.kind==='text'){items.push({kind:'say',step});continue;}
  if(step.kind==='owner'){items.push({kind:'steer',step});continue;}
  // A context compaction is a notice in the conversation at the point it happened, between the work before and after it.
  if(step.kind==='compaction'){items.push({kind:'compaction',step});continue;}
  // So is a switch to another model after errors (native-failover.ts).
  if(step.kind==='notice'){items.push({kind:'notice',step});continue;}
  // Reasoning belongs to the work around it (the 작업 내역 timeline); an empty one that was not hidden says nothing.
  if(step.kind==='thinking'){
   if(!step.hidden&&!step.text.trim())continue;
   const last=items.at(-1);
   if(last?.kind==='work')last.steps.push(step);
   else items.push({kind:'work',id:'work-'+step.id,steps:[step]});
   continue;
  }
  // The todo list is shown once, as its newest version, with the message (see runTodos), not as steps; a refused list stays a step.
  if((step.name==='todo_write'||step.name==='progress_card')&&step.state!=='failed')continue;
  const question=stepQuestion(step);
  if(question){items.push({kind:'ask',step,question});continue;}
  const last=items.at(-1);
  if(last?.kind==='work')last.steps.push(step);
  else items.push({kind:'work',id:'work-'+step.id,steps:[step]});
 }
 return items;
}
/**
 * The question still waiting for the owner: the run ended by asking it (finished, with the question as its last step).
 * Only the newest run of a session can be waiting; the caller checks that.
 */
export function pendingQuestion(view:RunView):{stepId:string;question:NativeQuestion}|null{
 const last=view.timeline.at(-1);
 if(view.run.state!=='succeeded'||last?.kind!=='tool'||last.state!=='done')return null;
 const question=stepQuestion(last);
 return question&&{stepId:last.id,question};
}
/** What a todo item shows: its own status, or `stopped` when its run ended badly (failed, cancelled, interrupted) with the item not done. */
export type TodoStatus=NativeTodo['status']|'stopped';
/** Turns a conversation draws at first, and adds each time the reader reaches its top: a long one is never drawn all at once. */
export const turnPage=30;
/** The newest `shown` turns of a conversation, and how many older ones are not drawn yet. */
export function visibleTurns<T>(roots:readonly T[],shown:number):{hidden:number;visible:readonly T[]}{
 const hidden=Math.max(0,roots.length-Math.max(1,shown));
 return {hidden,visible:hidden?roots.slice(hidden):roots};
}
export const runStopped=(state:NativeRunState)=>state==='failed'||state==='cancelled'||state==='interrupted';
export const todoStatus=(todo:NativeTodo,stopped:boolean):TodoStatus=>stopped&&todo.status!=='completed'?'stopped':todo.status;
/** The newest todo list the run wrote, or null when it wrote none the console can show. */
export function runTodos(timeline:readonly TimelineStep[]):NativeTodo[]|null{
 for(let index=timeline.length-1;index>=0;index--){
  const step=timeline[index]!;
  if(step.kind!=='tool'||step.source||step.name!=='todo_write'&&step.name!=='progress_card'||step.state!=='done')continue;
  // progress_card (OpenClaw parity): its plan is shown as the same list; a card with only a note shows that note as one item.
  if(step.name==='progress_card'){const card=progressCardTodos(step.input);if(card)return card;continue;}
  if(Array.isArray(step.todoSnapshot)){
   const snapshot=step.todoSnapshot.flatMap(raw=>{const parsed=NativeTodo.safeParse(raw);return parsed.success?[parsed.data]:[];});
   return snapshot.length?snapshot:null;
  }
  const parsed=NativeTodoList.safeParse(step.input);
  // An empty list only dropped what was open: nothing to show.
  if(parsed.success)return parsed.data.todos.length?parsed.data.todos:null;
 }
 return null;
}
/** A progress_card input as todo items (steps cut to the todo length), or null when it has neither plan nor note. */
export function progressCardTodos(input:unknown):NativeTodo[]|null{
 const value=(input&&typeof input==='object'?input:{}) as {plan?:unknown;markdown?:unknown};
 const plan=Array.isArray(value.plan)?value.plan.flatMap(item=>{const step=item as {step?:unknown;status?:unknown};return typeof step.step==='string'&&step.step.trim()&&(step.status==='pending'||step.status==='in_progress'||step.status==='completed')?[{content:step.step.trim().slice(0,120),status:step.status as NativeTodo['status']}]:[];}):[];
 if(plan.length)return plan.slice(0,50);
 const note=typeof value.markdown==='string'?value.markdown.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim():'';
 return note?[{content:note.slice(0,120),status:'in_progress'}]:null;
}
/** The owner's answer as the next message. It repeats the question, so the answer stands on its own in the agent's context. */
export function answerText(question:NativeQuestion,chosen:readonly string[],other:string):string{
 const labels=(question.options??[]).map(option=>option.label).filter(label=>chosen.includes(label));
 const answer=[...labels,...other.trim()?[other.trim()]:[]].join(', ');
 return '질문: '+question.question+'\n답변: '+answer;
}
/** The owner's survey answers as one message, a line per field (the same words a chat channel's survey result uses). */
export function surveyAnswerText(question:NativeQuestion,values:readonly string[]):string{
 return '질문: '+question.question+'\n답변:\n'+(question.fields??[]).map((field,index)=>'- '+field.label+': '+((values[index]??'').trim()||'(빈 답)')).join('\n');
}
/** What a question says about who answers it in a chat channel with several people, or '' for a plain question. */
export function audienceNote(question:NativeQuestion):string{
 const audience=question.audience??(question.kind==='poll'||question.kind==='survey'?'everyone':undefined);
 const where=question.kind==='poll'?'채팅 채널에서는 여러 사람이 투표하고, 마감되면 결과가 다음 메시지로 옵니다.':question.kind==='survey'?'채팅 채널에서는 여러 사람이 응답하고, 마감되면 모든 응답이 다음 메시지로 옵니다.':'';
 const who=audience==='requester'?'채팅에서는 요청한 사람만 답할 수 있습니다.':audience==='private'?'채팅에서는 요청한 사람에게만 선택지가 보입니다.':audience==='everyone'&&!where?'채팅에서는 누구나 답할 수 있습니다(먼저 답한 사람 기준).':'';
 const time=(question.kind==='poll'||question.kind==='survey')?' 마감: '+(question.durationMinutes??(question.kind==='poll'?60:1440))+'분 뒤.':'';
 return [who,where].filter(Boolean).join(' ')+(where?time:'');
}

export function workSummary(all:readonly WorkStep[]):string{
 const steps=all.filter((step):step is ToolStep=>step.kind==='tool'),thoughts=all.length-steps.length;
 const failed=steps.filter(step=>step.state==='failed').length,running=steps.filter(step=>step.state==='running').length;
 if(!steps.length)return '생각 '+thoughts+'회';
 return `${steps.length}단계${running?` · ${running}개 실행 중`:''}${failed?` · 실패 ${failed}`:''}${thoughts?` · 생각 ${thoughts}회`:''}`;
}

export type ThreadTone='idle'|'live'|'ok'|'bad'|'warn';
const threadStates:Record<NativeRunState,{label:string;tone:ThreadTone}>={
 queued:{label:'대기 중',tone:'live'},running:{label:'작업 중',tone:'live'},succeeded:{label:'완료',tone:'ok'},
 failed:{label:'실패',tone:'bad'},cancelled:{label:'취소됨',tone:'warn'},interrupted:{label:'중단됨',tone:'bad'},
};
export const threadState=(state:NativeRunState|null)=>state===null?{label:'새 세션',tone:'idle' as ThreadTone}:threadStates[state];
export const isLiveState=(state:NativeRunState|null)=>state==='queued'||state==='running';

export function formatElapsed(startMs:number,endMs:number):string{
 const ms=Math.max(0,endMs-startMs);
 if(ms<1000)return `${ms}ms`;
 const seconds=Math.round(ms/1000);
 if(seconds<60)return `${seconds}초`;
 const minutes=Math.floor(seconds/60);
 return minutes<60?`${minutes}분 ${seconds%60}초`:`${Math.floor(minutes/60)}시간 ${minutes%60}분`;
}
export function relativeTime(iso:string,nowMs:number):string{
 const at=Date.parse(iso);
 if(!Number.isFinite(at))return '';
 const minutes=Math.floor((nowMs-at)/60000);
 if(minutes<1)return '방금';
 if(minutes<60)return `${minutes}분 전`;
 if(minutes<1440)return `${Math.floor(minutes/60)}시간 전`;
 if(minutes<10080)return `${Math.floor(minutes/1440)}일 전`;
 return new Date(at).toLocaleDateString('ko-KR',{month:'numeric',day:'numeric'});
}

/** A web address that is safe to open: http(s) only, fragment dropped. Titles are page text and stay text. */
export interface WebLink {url:string;host:string;title:string}
export function webLink(raw:string,title=''):WebLink|null{
 try{
  const url=new URL(raw);
  if(url.protocol!=='http:'&&url.protocol!=='https:')return null;
  // Credentials typed into a command never become a clickable link; a fragment is the same page.
  url.username='';url.password='';url.hash='';
  return {url:url.href,host:url.hostname.replace(/^www\./,''),title:title.replace(/\s+/g,' ').trim()};
 }catch{return null;}
}
const searchEngines:readonly {host:RegExp;path?:RegExp;name:string;param:string}[]=[
 {host:/(^|\.)google\.[a-z.]+$/,path:/^\/search/,name:'Google',param:'q'},
 {host:/(^|\.)bing\.com$/,path:/^\/search/,name:'Bing',param:'q'},
 {host:/(^|\.)duckduckgo\.com$/,name:'DuckDuckGo',param:'q'},
 {host:/^search\.naver\.com$/,name:'네이버',param:'query'},
 {host:/^search\.daum\.net$/,name:'다음',param:'q'},
 {host:/^search\.brave\.com$/,name:'Brave',param:'q'},
 {host:/^search\.yahoo\.com$/,name:'Yahoo',param:'p'},
 {host:/(^|\.)ecosia\.org$/,name:'Ecosia',param:'q'},
 {host:/(^|\.)kagi\.com$/,path:/^\/search/,name:'Kagi',param:'q'},
];
/** The engine and query when an address is a search results page. */
export function searchOf(raw:string):{engine:string;query:string}|null{
 try{
  const url=new URL(raw);
  const engine=searchEngines.find(item=>item.host.test(url.hostname)&&(!item.path||item.path.test(url.pathname)));
  const query=engine&&url.searchParams.get(engine.param)?.trim();
  return engine&&query?{engine:engine.name,query}:null;
 }catch{return null;}
}

/** One place on the web an agent went: a search, a page it read, or an address a command fetched. */
export interface SourceVisit extends WebLink {
 id:string;runId:string;role:NativeRole;kind:'search'|'page'|'fetch';
 engine:string|null;query:string|null;state:ToolStep['state'];
 /** Outbound links the page listed (for a search page, its results). Empty when the page was opened but never read. */
 links:WebLink[];
}
export interface CitedLink extends WebLink {runId:string;role:NativeRole}
/** A file an agent read as input. The path is what the agent asked for: text, never a link. */
export interface FileSource {id:string;runId:string;role:NativeRole;path:string;name:string;reads:number;state:ToolStep['state']}
export interface SessionSources {visits:SourceVisit[];files:FileSource[];cited:CitedLink[]}
const fetchedUrls=/https?:\/\/[^\s'"<>`)\]]+/g;
function inlineLinks(items:readonly Inline[]):{href:string;text:string}[]{
 return items.flatMap(item=>item.type==='link'?[{href:item.href,text:item.text}]:item.type==='strong'?inlineLinks(item.children):[]);
}
/** Addresses an answer points to, from the same Markdown reading the message view uses. */
export function citedLinks(text:string):WebLink[]{
 return parseMarkdown(text).flatMap(block=>{
  const parts=block.type==='list'?block.items.flat():block.type==='table'?[...block.header,...block.rows.flat()].flat():'inline' in block?block.inline:[];
  return inlineLinks(parts).flatMap(link=>{const parsed=webLink(link.href,link.text===link.href?'':link.text);return parsed?[parsed]:[];});
 });
}
const inputText=(input:unknown,key:string)=>typeof input==='object'&&input!==null&&key in input&&typeof (input as Record<string,unknown>)[key]==='string'?(input as Record<string,string>)[key]!:'';

/**
 * Sources behind a set of runs (a run and its sub-agents, or a whole session): searches and pages from browser calls and
 * from any tool that reports `sources`, addresses fetched by commands, files read as input, and links cited in the answers.
 */
export function collectSources(views:readonly RunView[]):SessionSources{
 const visits:SourceVisit[]=[],files:FileSource[]=[],cited:CitedLink[]=[],citedSeen=new Set<string>();
 const walk=(view:RunView)=>{
  const {run}=view,byKey=new Map<string,SourceVisit>(),byPath=new Map<string,FileSource>();
  // One search is one entry however the engine rewrites its address; any other page is keyed by its address.
  const keyOf=(url:string)=>{const search=searchOf(url);return search?'search:'+search.engine+':'+search.query:url;};
  let opened:SourceVisit|undefined;
  const visit=(link:WebLink,step:ToolStep,kind:SourceVisit['kind']='page')=>{
   let found=byKey.get(keyOf(link.url));
   if(!found){
    const search=searchOf(link.url);
    found={...link,id:run.id+':'+link.url,runId:run.id,role:run.role,kind:search?'search':kind,engine:search?.engine??null,query:search?.query??null,state:step.state,links:[]};
    byKey.set(keyOf(link.url),found);visits.push(found);
   }
   found.state=step.state;
   if(link.title)found.title=link.title;
   return found;
  };
  for(const step of view.timeline){
   if(step.kind!=='tool')continue;
   const action=inputText(step.input,'action');
   // Only a navigation that succeeded and was not followed by another page change can own the next snapshot.
   if(step.name==='browser'&&action!=='snapshot'&&action!=='screenshot'&&action!=='status'&&action!=='tabs')opened=undefined;
   if(step.name==='browser'&&(action==='open'||action==='goto')){const link=webLink(inputText(step.input,'url')),found=link?visit(link,step):undefined;opened=step.state==='done'?found:undefined;}
   if(step.name==='read_file'){
    const path=inputText(step.input,'path').trim();
    if(path){
     let file=byPath.get(path);
     if(!file){file={id:run.id+':file:'+path,runId:run.id,role:run.role,path,name:path.replace(/\/+$/,'').split('/').at(-1)||path,reads:0,state:step.state};byPath.set(path,file);files.push(file);}
     // A file read again (another range of it) is one source; it counts as read once any attempt succeeded.
     file.reads++;
     if(file.state!=='done')file.state=step.state;
    }
   }
   if(step.name==='exec')for(const raw of inputText(step.input,'command').match(fetchedUrls)??[]){const link=webLink(raw.replace(/[.,;:!?]+$/,''));if(link)visit(link,step,'fetch');}
   const sources=step.sources;
   if(!sources)continue;
   const seen=new Set<string>(),links=sources.links.flatMap(item=>{const link=webLink(item.url,item.title);if(!link||seen.has(link.url))return [];seen.add(link.url);return [link];});
   const page=sources.page&&webLink(sources.page.url,sources.page.title);
   if(page){
    // The page a navigation landed on is that navigation's visit, even when redirects changed its address.
    let found=byKey.get(keyOf(page.url));
    if(!found&&opened&&opened.kind!=='search'&&!searchOf(page.url)){byKey.set(keyOf(page.url),opened);Object.assign(opened,{url:page.url,host:page.host});found=opened;}
    found??=visit(page,step);
    found.state=step.state;
    if(page.title)found.title=page.title;
    if(links.length>=found.links.length)found.links=links;
    opened=undefined;
   }
   else if(links.length){
    // A search tool with no page of its own: its results under the query it was given.
    const query=inputText(step.input,'query')||inputText(step.input,'q');
    visits.push({url:'',host:'',title:'',id:run.id+':'+step.id,runId:run.id,role:run.role,kind:'search',engine:step.name,query:query||null,state:step.state,links});
   }
  }
  const answer=run.finalText??view.timeline.filter(step=>step.kind==='text').at(-1)?.text??'';
  for(const link of citedLinks(answer)){
   if(citedSeen.has(link.url))continue;
   citedSeen.add(link.url);cited.push({...link,runId:run.id,role:run.role});
  }
  view.children.forEach(walk);
 };
 views.forEach(walk);
 return {visits,files,cited};
}
export const sourceCount=(sources:SessionSources)=>sources.visits.length+sources.files.length+sources.cited.length;

/**
 * Where a typed message goes: `new` is `/new` (opens a new conversation instead of sending), `side` is a command answered beside the conversation (not recorded, the running task untouched),
 * `command` one Control answers in the conversation, `chat` a message for the agent, `empty` nothing to send.
 */
export function composerRoute(draft:string):'empty'|'new'|'side'|'command'|'chat'{
 const message=draft.trim();
 if(!message)return 'empty';
 const command=parseNativeCommand(message);
 // `/new [title]` is not sent: it opens a new empty conversation (and rebinds the channel of a Discord-bound one).
 if(command?.name==='new')return 'new';
 return command?isSideCommand(command)?'side':'command':'chat';
}
/** How the command list marks a command: `always` answered beside the conversation, `read` only when given no argument (reading a setting), null recorded. */
export function sideTag(name:NativeCommandName):'always'|'read'|null{
 if(name==='new')return null;
 if(name==='btw'||isSideCommand({name,args:''}))return name==='model'||name==='effort'||name==='fast'?'read':'always';
 return null;
}

const shortId=(id:string|undefined)=>id?(id.length>8?'…'+id.slice(-6):id):undefined;
/** The chat platform a channel conversation came from (Telegram and Slack sessions are stored like Discord ones, `origin.platform`). */
export function originPlatform(origin:NativeOrigin|null|undefined):string{return origin?.platform==='telegram'?'Telegram':origin?.platform==='slack'?'Slack':origin?.platform==='googlechat'?'Google Chat':'Discord';}
/** One line saying where a chat-channel conversation lives: a DM and with whom, or a server channel, prefixed by the platform; plain "Discord" when unknown. */
export function originLabel(origin:NativeOrigin|null|undefined):string{
 const platform=originPlatform(origin);
 if(!origin)return platform;
 if(origin.kind==='dm'){
  const who=origin.userName?.trim()||shortId(origin.userId);
  return platform+' DM'+(who?' · '+who:'');
 }
 // "Discord · 서버 · 카테고리 / #채널", the way the channel picker names a channel (the category only when Control knows it).
 const server=origin.guildName?.trim()||shortId(origin.guildId),channel=origin.channelName?.trim()||shortId(origin.channelId),category=origin.categoryName?.trim();
 if(category&&channel)return platform+' · '+[server,category+' / #'+channel].filter(Boolean).join(' · ');
 return platform+(server||channel?' · '+[server,channel&&'#'+channel].filter(Boolean).join(' '):'');
}
/** Every detail of the origin, one per line, for a tooltip: server, channel, user and their ids. */
export function originDetails(origin:NativeOrigin|null|undefined):string{
 const platform=originPlatform(origin);
 if(!origin)return platform+'에서 온 대화';
 const named=(name:string|undefined,id:string|undefined)=>[name,id&&'('+id+')'].filter(Boolean).join(' ');
 return [
  origin.kind==='dm'?platform+' DM':platform+(platform==='Discord'?' 서버 채널':' 채널'),
  origin.kind==='guild'&&(origin.guildName||origin.guildId)?(platform==='Slack'?'워크스페이스: ':'서버: ')+named(origin.guildName,origin.guildId):'',
  origin.categoryName?'카테고리: '+origin.categoryName:'',
  '채널: '+named(origin.channelName&&'#'+origin.channelName,origin.channelId),
  origin.userName||origin.userId?(origin.kind==='dm'?'상대: ':'마지막 작성자: ')+named(origin.userName,origin.userId):'',
 ].filter(Boolean).join('\n');
}
/** What a sub-agent works with, in one line: "claude-sonnet-5.5 · high · standard". Empty when its events did not say. */
export function attemptLabel(attempt:RunView['attempt']):string{
 if(!attempt)return '';
 return [attempt.model,attempt.effort,attempt.tier,attempt.connectionLabel,attempt.ladder&&'사다리 '+attempt.ladder,attempt.auto,attempt.attempt!==undefined&&attempt.attempt>1?'시도 '+attempt.attempt+(attempt.of!==undefined?'/'+attempt.of:''):''].filter(Boolean).join(' · ');
}
