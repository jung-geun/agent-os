import {randomUUID} from 'node:crypto';
import {mkdir,open,readdir,stat,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import type {ImageContent,TextContent} from '@earendil-works/pi-ai';
import {AppError} from '@agent-os/contracts';

/*
 * Tool output compaction (the "tokenjuice" idea): a tool result is made smaller before it enters the model's context, never the
 * other way round. Colour codes go, carriage-return redraws (progress bars, spinners) keep only their last frame, runs of the same
 * line and of progress lines are folded into one line that says how many there were, and an output that is still too long keeps
 * its head and its tail; the middle is replaced by a marker that names the file the whole output was saved to (read_file can open
 * it) and keeps every error/warning line of the cut part with its line number. The journal and the web view keep showing what
 * the tool returned (their own preview of it); only what the model reads is shaped here.
 */

/** The size above which an output is cut: `agent.toolOutputLimitKb` (agentos_settings), 16 KB unless changed. */
export const toolOutputLimits={defaultKb:16,minKb:4,maxKb:1024} as const;
const settingsFile='tool-output.json';
/** Saved outputs kept per folder, and for how long. */
const keepFiles=100,keepMs=3*24*60*60_000;
const lineClip=4000,errorLineClip=300;

// CSI (colours, cursor moves), OSC (titles, hyperlinks) and the remaining two-byte escapes.
const ansi=/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;
export function stripAnsi(text:string):string{return text.replace(ansi,'');}

/** Lines worth keeping even from the part of a long output that is left out. */
export const errorLine=/error|fail|warn|traceback|panic|exception|fatal|ERR!|denied|refused|✗|✖/i;
/** A line that only reports progress: percentages, bars, spinners, transfer sizes, package-manager and docker layer status. */
const progressLine=new RegExp([
 String.raw`\b\d{1,3}(?:\.\d+)?\s?%`,
 String.raw`\[[=#>\-.\s*]{4,}\]`,
 '[█▓▒░■□▏▎▍▌▋▊▉⣿⣀]{3,}',
 String.raw`^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒⣾⣽⣻⢿⡿⣟⣯⣷|/\\-]\s+\S`,
 String.raw`\d+(?:\.\d+)?\s?[kKMG]i?B\s*/\s*\d+(?:\.\d+)?\s?[kKMG]i?B`,
 String.raw`^\s*Progress: resolved \d+`,
 String.raw`^\s*[0-9a-f]{12}: (?:Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)`,
 String.raw`^\s*(?:Downloading|Extracting|Fetching|Resolving|Receiving objects|Resolving deltas|Counting objects|Compressing objects|Writing objects)\b.*\d`,
].join('|'),'i');
const isProgress=(line:string)=>line.trim()!==''&&!errorLine.test(line)&&progressLine.test(line);
/** Two lines of one kind: the same text once numbers, hex ids and durations are taken out. */
const shape=(line:string)=>line.replace(/\b[0-9a-f]{7,64}\b/gi,'x').replace(/\d+(?:[.,:]\d+)*/g,'#').trim();
const bytes=(text:string)=>Buffer.byteLength(text,'utf8');
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max)+'…(이 줄 '+(text.length-max)+'자 생략)':text;

interface Line {text:string;/** 1-based line number in the saved full output, or null for a marker. */line:number|null}

/** One terminal line as it was last drawn: the last frame of a `\r` redraw, backspaces applied, other control characters dropped. */
function drawn(line:string):string{
 let text=line;
 if(text.includes('\r')){const frames=text.split('\r');text=frames.reverse().find(frame=>frame.trim()!=='')??'';}
 while(/[^\x08\n]\x08/.test(text))text=text.replace(/[^\x08\n]\x08/g,'');
 return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'').trimEnd();
}

/** The output as plain lines (what is saved and what line numbers refer to). */
export function plainLines(raw:string):string[]{
 return stripAnsi(raw).replace(/\r+\n/g,'\n').split('\n').map(drawn);
}

/** Folds repeated lines, progress runs and runs of lines of one shape; every kept line keeps its number. */
export function foldLines(lines:readonly string[]):Line[]{
 const out:Line[]=[];
 for(let index=0;index<lines.length;){
  const text=lines[index]!;
  let same=index+1;while(same<lines.length&&lines[same]===text)same++;
  if(same-index>=3){
   out.push({text,line:index+1});
   if(text.trim()!=='')out.push({text:'…(같은 줄 '+(same-index)+'번 반복)',line:null});
   index=same;continue;
  }
  let progress=index;while(progress<lines.length&&isProgress(lines[progress]!))progress++;
  if(progress-index>=4){
   out.push({text,line:index+1},{text:'…(진행 표시 줄 '+(progress-index-3)+'개 접음)',line:null});
   for(let at=progress-2;at<progress;at++)out.push({text:lines[at]!,line:at+1});
   index=progress;continue;
  }
  const kind=shape(text);
  let similar=index+1;
  if(kind!==''&&kind!==text.trim()&&!errorLine.test(text))while(similar<lines.length&&!errorLine.test(lines[similar]!)&&shape(lines[similar]!)===kind)similar++;
  if(similar-index>=5){
   out.push({text,line:index+1},{text:'…(비슷한 줄 '+(similar-index-2)+'개 접음)',line:null},{text:lines[similar-1]!,line:similar});
   index=similar;continue;
  }
  out.push({text,line:index+1});index++;
 }
 return out;
}

export interface CompactOptions {
 /** Bytes the model may get; longer outputs keep head and tail. */
 limitBytes:number;
 /** Keeps the whole output (as plain lines) and returns where; null when it could not. Called only for an output that is cut. */
 save?:((text:string)=>Promise<string|null>)|undefined;
}
export interface Compacted {text:string;changed:boolean;cut:boolean;savedTo:string|null;originalBytes:number}

/** The output as the model should read it. */
export async function compactOutput(raw:string,options:CompactOptions):Promise<Compacted>{
 const originalBytes=bytes(raw),lines=plainLines(raw),folded=foldLines(lines);
 const plain=folded.map(item=>item.text).join('\n');
 if(bytes(plain)<=options.limitBytes)return {text:plain,changed:plain!==raw,cut:false,savedTo:null,originalBytes};
 const limit=Math.max(1024,options.limitBytes),headBudget=Math.floor(limit*0.45),tailBudget=Math.floor(limit*0.35),errorBudget=limit-headBudget-tailBudget;
 const head:Line[]=[],tail:Line[]=[];let used=0;
 for(const item of folded){
  const text=clip(item.text,Math.min(lineClip,headBudget)),size=bytes(text)+1;
  if(head.length&&used+size>headBudget)break;
  head.push({...item,text});used+=size;
 }
 used=0;
 for(let at=folded.length-1;at>=head.length;at--){
  const item=folded[at]!,text=clip(item.text,Math.min(lineClip,tailBudget)),size=bytes(text)+1;
  if(tail.length&&used+size>tailBudget)break;
  tail.unshift({...item,text});used+=size;
 }
 const middle=folded.slice(head.length,folded.length-tail.length);
 const firstLine=middle.find(item=>item.line!==null)?.line??null,lastLine=middle.findLast(item=>item.line!==null)?.line??null;
 const omitted=firstLine!==null&&lastLine!==null?lastLine-firstLine+1:middle.length;
 const savedTo=options.save?await options.save(lines.join('\n')).catch(()=>null):null;
 const errors:string[]=[];let errorBytes=0,moreErrors=0;
 for(const item of middle){
  if(item.line===null||!errorLine.test(item.text))continue;
  const text='L'+item.line+': '+clip(item.text.trim(),errorLineClip);
  if(errorBytes+bytes(text)+1>errorBudget){moreErrors++;continue;}
  errors.push(text);errorBytes+=bytes(text)+1;
 }
 const where=savedTo?'전체 출력: '+savedTo+' (read_file'+(firstLine!==null?'로 offset '+firstLine+'부터':'로')+' 볼 수 있습니다)':'전체 출력은 저장하지 못했습니다';
 const marker=['…(중간 '+omitted+'줄, 약 '+Math.ceil(bytes(middle.map(item=>item.text).join('\n'))/1024)+'KB 생략 — '+where+')'];
 if(errors.length||moreErrors)marker.push('[생략 구간의 오류·경고 줄'+(moreErrors?' (+'+moreErrors+'줄 더 있음)':'')+']',...errors,'[/생략 구간]');
 const text=[...head.map(item=>item.text),...marker,...tail.map(item=>item.text)].join('\n');
 return {text,changed:true,cut:true,savedTo,originalBytes};
}

/** Writes a full output to `<dir>/<id>.txt` (folder made with a `.gitignore` that ignores it all) and drops old ones; returns the path. */
export async function saveToolOutput(dir:string,text:string):Promise<string>{
 await mkdir(dir,{recursive:true});
 await writeFile(join(dir,'.gitignore'),'*\n',{flag:'wx'}).catch(()=>undefined);
 const path=join(dir,new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID().slice(0,8)+'.txt');
 const handle=await open(path,'wx',0o644);
 try{await handle.writeFile(text);}finally{await handle.close();}
 void prune(dir).catch(()=>undefined);
 return path;
}
async function prune(dir:string){
 const names=(await readdir(dir)).filter(name=>name.endsWith('.txt'));
 const items=await Promise.all(names.map(async name=>({path:join(dir,name),at:(await stat(join(dir,name)).catch(()=>undefined))?.mtimeMs??0})));
 items.sort((a,b)=>b.at-a.at);
 const now=Date.now();
 await Promise.all(items.filter((item,index)=>index>=keepFiles||now-item.at>keepMs).map(item=>unlink(item.path).catch(()=>undefined)));
}

/** Tools whose output size the model already chose (or that hand back a file's own lines): never cut a second time here. */
// agentos_settings: its catalogue is bounded and must reach the agent whole (a cut middle would hide settings, e.g. once the safety.* rows were added).
const ownLimits:ReadonlySet<string>=new Set(['exec','read_file','read_pdf','read_document','web_fetch','browser','vault_read','agentos_settings']);
type Block=TextContent|ImageContent;
/**
 * For afterToolCall: a text result of any other tool (MCP tools, web search, sub-agent results…) above the limit, compacted.
 * Pictures and other blocks stay as they are. undefined when nothing changes.
 */
export async function compactToolResult(name:string,result:{content?:readonly Block[]|undefined;details?:unknown},options:CompactOptions):Promise<{content:Block[];details:unknown}|undefined>{
 if(ownLimits.has(name)||!result.content?.length)return undefined;
 const texts=result.content.filter((block):block is TextContent=>block.type==='text'&&typeof block.text==='string');
 const joined=texts.map(block=>block.text).join('\n');
 if(bytes(joined)<=options.limitBytes)return undefined;
 const compacted=await compactOutput(joined,options);
 const details=result.details&&typeof result.details==='object'&&!Array.isArray(result.details)?{...result.details as Record<string,unknown>,compacted:{originalBytes:compacted.originalBytes,savedTo:compacted.savedTo}}:result.details;
 return {content:[{type:'text' as const,text:compacted.text},...result.content.filter(block=>block.type!=='text')],details};
}

/** The limit in KB from the settings store (default when unset or unreadable). */
export async function readToolOutputLimitKb(store:{get(name:string):Promise<string|undefined>}):Promise<number>{
 try{
  const value=(JSON.parse(await store.get(settingsFile)??'{}') as {limitKb?:unknown}).limitKb;
  return typeof value==='number'&&Number.isInteger(value)&&value>=toolOutputLimits.minKb&&value<=toolOutputLimits.maxKb?value:toolOutputLimits.defaultKb;
 }catch{return toolOutputLimits.defaultKb;}
}
/** Rows for the agentos_settings catalogue (spread into its list). */
export function toolOutputSettingRows(store:{get(name:string):Promise<string|undefined>;set(name:string,value:string):Promise<void>}){
 return [{
  key:'agent.toolOutputLimitKb',group:'에이전트',
  description:'도구 출력이 이 크기를 넘으면 앞·뒤만 모델에 보내고 중간은 생략합니다(오류·경고 줄은 남김). 전체 출력은 작업 폴더의 .agentos/tool-output/에 저장되어 read_file로 볼 수 있습니다. 다음 실행부터 적용.',
  values:toolOutputLimits.minKb+' ~ '+toolOutputLimits.maxKb+' (KB), 기본 '+toolOutputLimits.defaultKb,who:'manager' as const,
  read:async()=>readToolOutputLimitKb(store),
  parse:(input:unknown)=>{
   const value=typeof input==='string'&&input.trim()!==''?Number(input.trim().replace(/\s*kb$/i,'')):input;
   if(typeof value!=='number'||!Number.isInteger(value)||value<toolOutputLimits.minKb||value>toolOutputLimits.maxKb)throw new AppError('invalid_input',toolOutputLimits.minKb+'~'+toolOutputLimits.maxKb+' 사이의 정수(KB)여야 합니다.',422);
   return value;
  },
  write:async(value:unknown)=>{await store.set(settingsFile,JSON.stringify({limitKb:value}));},
 }];
}
