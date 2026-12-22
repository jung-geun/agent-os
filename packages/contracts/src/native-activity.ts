/**
 * What an agent is doing, in words the owner reads: a tool call as icon + name + its key argument, the outcome of a call in one
 * line, and the tail of its current reasoning. Shared by the web conversation, the Discord live view and the transcript export,
 * so a step reads the same everywhere. Pure functions over recorded event payloads; a field that is missing or of another type is
 * simply left out.
 */

/** One icon per kind of step. */
export const toolIcons:Record<string,string>={exec:'💻',read_file:'📖',write_file:'📝',edit_file:'✏️',list_dir:'📂',browser:'🌐',spawn_agent:'🤖',wait_agent:'⏳',list_agents:'📋',cancel_agent:'🛑',ask_user:'❓',todo_write:'📋',project_todo:'🗂️',agentos_upgrade:'🛠️',memory_search:'🔍',memory_remember:'🧠',vault_read:'📚',context_compact:'🗜',run_retry:'🔁'};
/** Friendly names; a tool not listed here shows its own name. */
export const toolNames:Record<string,string>={exec:'명령 실행',read_file:'파일 읽기',write_file:'파일 쓰기',edit_file:'파일 수정',list_dir:'폴더 보기',browser:'브라우저',
 spawn_agent:'하위 에이전트 시작',wait_agent:'하위 에이전트 대기',list_agents:'하위 에이전트 목록',cancel_agent:'하위 에이전트 취소',ask_user:'질문',todo_write:'세션 TODO 갱신',project_todo:'프로젝트 TODO',
 agentos_upgrade:'AgentOS 업그레이드',memory_search:'기억 검색',memory_remember:'기억 저장',vault_read:'기억 읽기',context_compact:'컨텍스트 압축',artifact_create:'아티팩트 만들기',artifact_update:'아티팩트 수정',artifact_read:'아티팩트 읽기',artifact_list:'아티팩트 목록',run_retry:'재시도'};
/** What a hidden reasoning shows: the provider returned it encrypted, redacted or without a summary. */
export const thinkingHidden='생각 중 (내용 비공개)';
/** How much reasoning a run records: per model reply and per run, in characters. Past it the rest is left out with `thinkingCutNote`. */
export const thinkingLimits={turn:20_000,run:200_000} as const;
export const thinkingCutNote='\n… (생각이 길어 나머지는 기록하지 않았습니다)';

const firstLine=(value:string)=>value.split('\n').map(line=>line.trim()).find(Boolean)??'';
/** Cuts to `max` characters (never inside a surrogate pair), with an ellipsis when it was cut. */
export function clipText(value:string,max:number){
 if(value.length<=max)return value;
 let out='';
 for(const point of value){if(out.length+point.length>max-1)break;out+=point;}
 return out+'…';
}
const oneLine=(value:string)=>value.replace(/\s+/g,' ').trim();

/**
 * A field of a recorded tool input. A long input is recorded cut short (`truncated`: the start of its JSON text, beside the key
 * fields that were kept whole): a string field missing from the object is read from that text, as far as it got.
 */
export function inputField(input:unknown,key:string):string{
 if(typeof input!=='object'||input===null)return '';
 const record=input as Record<string,unknown>,value=record[key];
 if(typeof value==='string')return value;
 if(typeof record.truncated!=='string')return '';
 let cut=new RegExp('"'+key+'"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)').exec(record.truncated)?.[1];
 if(!cut)return '';
 if((/\\+$/.exec(cut)?.[0].length??0)%2)cut=cut.slice(0,-1);
 try{return JSON.parse('"'+cut.replace(/\\u[0-9a-fA-F]{0,3}$/,'')+'"') as string;}catch{return '';}
}
const listField=(input:unknown,key:string):string[]=>{
 const value=typeof input==='object'&&input!==null?(input as Record<string,unknown>)[key]:undefined;
 return Array.isArray(value)?value.filter((item):item is string=>typeof item==='string'):[];
};

export interface ToolBriefOptions {
 /** The title of a child agent by its run id, for wait_agent and cancel_agent; undefined when unknown (its short id shows). */
 childTitle?:(runId:string)=>string|undefined;
 /** A short title for a spawn's task; by default its first line. */
 taskTitle?:(task:string)=>string;
 /** Longest key argument, in characters (default 100). */
 max?:number;
}
export interface ToolBrief {icon:string;name:string;/** The key argument on one line: the command, the path, the query, the children waited for … or ''. */arg:string}
/** A tool call as icon, friendly name and key argument, from its recorded input. */
export function toolBrief(name:string,input:unknown,options:ToolBriefOptions={}):ToolBrief{
 const max=options.max??100,field=(key:string)=>inputField(input,key),line=(value:string)=>clipText(oneLine(firstLine(value)),max);
 const child=(id:string)=>{const title=options.childTitle?.(id);return title?oneLine(title):id.slice(0,8);};
 let arg='';
 switch(name){
  case 'exec':arg=line(field('command'));break;
  case 'read_file':case 'write_file':case 'edit_file':case 'list_dir':arg=line(field('path'));break;
  case 'browser':arg=clipText(oneLine([field('action'),field('url')||field('selector')||field('ref')||field('text')||field('name')].filter(Boolean).join(' ')),max);break;
  case 'memory_search':arg=line(field('query'));break;
  case 'memory_remember':arg=line(field('title'));break;
  case 'vault_read':arg=line(field('ref'));break;
  case 'spawn_agent':{
   const task=field('task'),title=task?(options.taskTitle?options.taskTitle(task):firstLine(task)):'';
   arg=clipText(oneLine([field('role'),field('tier'),title].filter(Boolean).join(' · ')),max);
   break;
  }
  case 'wait_agent':{
   const ids=[...listField(input,'runIds'),...field('runId')?[field('runId')]:[]];
   arg=ids.length?clipText((ids.length>1?ids.length+'개: ':'')+ids.map(child).join(', '),max):'';
   break;
  }
  case 'cancel_agent':arg=field('runId')?clipText(child(field('runId')),max):'';break;
  case 'agentos_upgrade':arg=field('action');break;
  case 'ask_user':arg=line(field('question'));break;
  case 'artifact_create':case 'artifact_update':arg=line(field('title')||field('note'));break;
  case 'todo_write':{const count=Array.isArray((input as {todos?:unknown}|null)?.todos)?((input as {todos:unknown[]}).todos).length:0;arg=count?count+'개 항목':'';break;}
  // A tool added later (automation, MCP …): the field that usually says what it acts on.
  default:arg=line(field('command')||field('path')||field('url')||field('query')||field('action')||field('name'));
 }
 return {icon:toolIcons[name]??'🔧',name:toolNames[name]??name,arg};
}

/** How a command ended, from its result: "exit 0", "시간 초과", "강제 종료" (or '' when the result does not say). */
export function execStatus(summary:string,exitCode?:unknown):string{
 if(typeof exitCode==='number'&&Number.isInteger(exitCode))return 'exit '+exitCode;
 const match=/\[(exit code (-?\d+)|timed out[^\];]*|killed by [A-Z0-9]+)[^\]]*\]\s*$/.exec(summary.trimEnd());
 if(!match)return '';
 return match[2]!==undefined?'exit '+match[2]:match[1]!.startsWith('timed')?'시간 초과':'강제 종료';
}
/**
 * The outcome of a finished call in one line: the exit status of a command (and its first output line when it failed), else the
 * first line of the result that is not an echo of the command. '' when there is nothing worth showing.
 */
export function toolOutcome(name:string,summary:unknown,isError:boolean,exitCode?:unknown,max=80):string{
 const text=typeof summary==='string'?summary:'';
 const lines=text.split('\n').map(item=>item.trim()).filter(item=>item&&!item.startsWith('$ ')&&!/^\[(exit code|timed out|killed by)/.test(item));
 if(name==='exec'){
  const status=execStatus(text,exitCode);
  return [status,isError&&lines[0]?clipText(oneLine(lines[0]),max):''].filter(Boolean).join(' · ');
 }
 return lines[0]?clipText(oneLine(lines[0]),max):'';
}

/** Seconds (or minutes) a step took: "0.4s", "12s", "3m 05s". */
export function shortDuration(ms:number):string{
 if(!Number.isFinite(ms)||ms<0)return '';
 if(ms<1000)return (Math.max(ms,0)/1000).toFixed(1)+'s';
 const seconds=Math.round(ms/1000);
 if(seconds<60)return seconds+'s';
 return Math.floor(seconds/60)+'m '+String(seconds%60).padStart(2,'0')+'s';
}

/** The last one or two sentences of a reasoning, on one line and at most `max` characters: what the agent thinks right now. */
export function thinkingTail(text:string,max=200):string{
 const flat=oneLine(text.replace(/[*_`#>]+/g,''));
 if(!flat)return '';
 const sentences=flat.split(/(?<=[.!?。…])\s+/).map(item=>item.trim()).filter(Boolean);
 let tail=sentences.at(-1)??flat;
 if(sentences.length>1&&tail.length<max/2)tail=sentences.at(-2)+' '+tail;
 if(tail.length<=max)return tail;
 // Too long: its end, from a word boundary.
 const points=Array.from(tail),kept=points.slice(-(max-1)).join('');
 return '…'+kept.replace(/^\S{0,20}\s/,'');
}

/*
 * Human in the loop (apps/control/src/native-async.ts Attention): a message sent while a run works is read at its next step. Calls
 * that only wait return at once and a long exec moves to a background job, so every surface says that, the same way.
 */
/** Tools that stop waiting when a message arrives, and tools whose long call moves to a background job. */
const waitingTools=new Set(['wait_agent','ask_wait','jobs']),handedOffTools=new Set(['exec']);
/** What a message sent into a working run does, from the tools the run has running now (their names). */
export function steeredLine(running:readonly string[]):string{
 const waits=running.some(name=>waitingTools.has(name)),commands=running.some(name=>handedOffTools.has(name));
 const doing=[waits?'기다리던 도구를 멈추고':'',commands?'진행 중인 명령은 오래 걸리면 백그라운드로 넘기고':''].filter(Boolean).join(', ');
 return '↪ 새 메시지를 받았습니다 · '+(doing?doing+' 바로 반영합니다':running.length?'지금 단계가 끝나는 대로 반영합니다':'다음 단계에서 바로 반영합니다');
}
/** The text reply to a message that went into a working run (when no reaction acknowledges it). */
export const steeredAck='✅ 입력이 전달되었습니다. 다음 단계에서 바로 반영합니다(기다리던 도구는 멈추고, 오래 걸리는 명령은 백그라운드로 넘깁니다).';
/** A `run.job` with `handedOff`: a foreground call moved to a background job because a message arrived. */
export function handoffNotice(label:string,jobId:string):string{
 return '⏩ 메시지가 도착해 진행 중이던 '+clipText(oneLine(label),80)+'을(를) 백그라운드 작업 '+jobId+'(으)로 넘기고 메시지를 반영합니다';
}
