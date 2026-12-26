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
export {plainLines,stripAnsi,foldLines,errorLine} from './output-plan.ts';
import {planOutput} from './output-plan.ts';
import {timedStep} from './slow-step.ts';
import {planLargeOutput} from './output-offload.ts';
const bytes=(s:string)=>Buffer.byteLength(s,'utf8');
export interface CompactOptions {
 /** Bytes the model may get; longer outputs keep head and tail. */
 limitBytes:number;
 /** Keeps the whole output (as plain lines) and returns where; null when it could not. Called only for an output that is cut. */
 save?:((text:string)=>Promise<string|null>)|undefined;
}
export interface Compacted {text:string;changed:boolean;cut:boolean;savedTo:string|null;originalBytes:number}

/** The output as the model should read it. */
export async function compactOutput(raw:string,options:CompactOptions):Promise<Compacted>{
 const plan=raw.length<128*1024?timedStep('tool-output.plan',()=>planOutput(raw,options.limitBytes,!!options.save)):await planLargeOutput(raw,options.limitBytes,!!options.save);
 if(!plan.cut)return {...plan,savedTo:null};
 const savedTo=options.save&&plan.full!==null?await options.save(plan.full).catch(()=>null):null;
 const where=savedTo?'전체 출력: '+savedTo+' (read_file'+(plan.firstLine!==null?'로 offset '+plan.firstLine+'부터':'로')+' 볼 수 있습니다)':'전체 출력은 저장하지 못했습니다';
 return {text:plan.before+where+plan.after,changed:true,cut:true,savedTo,originalBytes:plan.originalBytes};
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
