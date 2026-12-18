import {open,readdir,realpath,stat} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {AppError} from '@agent-os/contracts';

/*
 * Reads a session file of another coding agent (never writes it) into a plain conversation AgentOS can show and continue:
 *  - Claude Code: ~/.claude/projects/<project>/<session>.jsonl. One JSON object per line; `type: "user"|"assistant"` lines carry
 *    `message.content` (a string, or blocks: text, thinking, tool_use {id,name,input}, tool_result {tool_use_id,content,is_error}).
 *    Assistant lines are written per block (several lines share one message id). `isSidechain` lines are sub-agent traffic, `isMeta`
 *    lines are injected reminders; both are skipped, as are queue, attachment, hook and cost records.
 *  - Codex: ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl. Lines are `{type:"session_meta"|"response_item"|"event_msg"|…, payload}`; the
 *    conversation is the `response_item` payloads: message (role, content input_text/output_text), function_call / custom_tool_call
 *    (name, arguments|input, call_id) and their `*_output`. Older rollouts have the item itself as the line (no payload wrapper).
 * Tool calls and results are kept as one-line summaries, not raw output; reasoning is dropped (it is encrypted in both formats).
 */
export type ImportSource='claude-code'|'codex';
export interface ImportedTool {name:string;detail:string;summary:string;isError:boolean}
export interface ImportedStep {kind:'say';text:string}
export interface ImportedTurn {prompt:string;at:number;texts:string[];tools:ImportedTool[]}
export interface ImportedConversation {source:ImportSource;sourceId:string;title:string;cwd:string|null;startedAt:number;turns:ImportedTurn[];skippedLines:number}

export const importLimits={fileBytes:64*1024*1024,files:300,promptChars:20_000,textChars:30_000,summaryChars:300,detailChars:200,turns:2000} as const;
const clip=(text:string,max:number)=>text.length>max?text.slice(0,max-1)+'…':text;
const oneLine=(text:string,max:number)=>clip(text.replace(/\s+/g,' ').trim(),max);
const isObject=(value:unknown):value is Record<string,unknown>=>typeof value==='object'&&value!==null&&!Array.isArray(value);
const str=(value:unknown)=>typeof value==='string'?value:'';
const time=(value:unknown,fallback:number)=>{const at=typeof value==='string'?Date.parse(value):NaN;return Number.isFinite(at)?at:fallback;};

function lines(text:string):{objects:Record<string,unknown>[];bad:number}{
 const objects:Record<string,unknown>[]=[];let bad=0;
 for(const line of text.split('\n')){
  if(!line.trim())continue;
  try{const value=JSON.parse(line) as unknown;if(isObject(value))objects.push(value);else bad++;}catch{bad++;}
 }
 return {objects,bad};
}
/** What a tool result block holds as text. */
function resultText(content:unknown):string{
 if(typeof content==='string')return content;
 if(Array.isArray(content))return content.map(item=>isObject(item)?str(item.text)||str(item.output):typeof item==='string'?item:'').filter(Boolean).join('\n');
 return '';
}
const toolDetail=(name:string,input:unknown)=>{
 if(typeof input==='string')return oneLine(input,importLimits.detailChars);
 if(!isObject(input))return '';
 const pick=str(input.command)||str(input.cmd)||str(input.file_path)||str(input.path)||str(input.pattern)||str(input.url)||str(input.description)||str(input.query)||str(input.prompt);
 return oneLine(pick||JSON.stringify(input),importLimits.detailChars);
};
/** Text a person typed, as opposed to what the tool injected into the user role. */
const injected=/^\s*<(?:system-reminder|command-(?:name|message|args)|local-command-(?:stdout|caveat)|environment_context|user_instructions|permissions|turn_aborted|user-prompt-submit-hook)\b|^\s*(?:# AGENTS\.md|Caveat: The messages below)/i;

class Builder {
 turns:ImportedTurn[]=[];
 private tools=new Map<string,ImportedTool>();
 user(text:string,at:number){
  const prompt=clip(text.trim(),importLimits.promptChars);
  if(!prompt)return;
  this.turns.push({prompt,at,texts:[],tools:[]});
 }
 assistant(text:string){
  const turn=this.turns.at(-1);
  if(!turn||!text.trim())return;
  turn.texts.push(clip(text.trim(),importLimits.textChars));
 }
 call(id:string,name:string,input:unknown){
  const turn=this.turns.at(-1);
  if(!turn)return;
  const tool:ImportedTool={name:name||'tool',detail:toolDetail(name,input),summary:'',isError:false};
  turn.tools.push(tool);
  if(id)this.tools.set(id,tool);
 }
 result(id:string,output:string,isError:boolean){
  const tool=this.tools.get(id);
  if(!tool)return;
  tool.summary=oneLine(output,importLimits.summaryChars);tool.isError=isError;
 }
}

export function parseClaudeCode(text:string):ImportedConversation|null{
 const {objects,bad}=lines(text),build=new Builder();
 let sourceId='',cwd:string|null=null,startedAt=0,title='';
 for(const line of objects){
  const type=str(line.type);
  if(!sourceId&&str(line.sessionId))sourceId=str(line.sessionId);
  if(!cwd&&str(line.cwd))cwd=str(line.cwd);
  if(type==='summary'&&!title)title=str(line.summary);
  if(type==='custom-title'||type==='ai-title'){title=str(line.customTitle)||str(line.aiTitle)||str(line.title)||title;}
  if(type!=='user'&&type!=='assistant')continue;
  if(line.isSidechain===true||line.isMeta===true||!isObject(line.message))continue;
  const at=time(line.timestamp,Date.now());
  if(!startedAt)startedAt=at;
  const content=line.message.content;
  if(type==='user'){
   if(typeof content==='string'){if(!injected.test(content))build.user(content,at);continue;}
   if(!Array.isArray(content))continue;
   const typed:string[]=[];
   for(const block of content){
    if(!isObject(block))continue;
    if(block.type==='tool_result')build.result(str(block.tool_use_id),resultText(block.content),block.is_error===true);
    else if(block.type==='text'&&!injected.test(str(block.text)))typed.push(str(block.text));
   }
   if(typed.length)build.user(typed.join('\n'),at);
   continue;
  }
  if(typeof content==='string'){build.assistant(content);continue;}
  if(!Array.isArray(content))continue;
  for(const block of content){
   if(!isObject(block))continue;
   if(block.type==='text')build.assistant(str(block.text));
   else if(block.type==='tool_use')build.call(str(block.id),str(block.name),block.input);
  }
 }
 if(!build.turns.length)return null;
 return {source:'claude-code',sourceId,title:oneLine(title||build.turns[0]!.prompt,80),cwd,startedAt:startedAt||Date.now(),turns:build.turns.slice(0,importLimits.turns),skippedLines:bad};
}

export function parseCodex(text:string):ImportedConversation|null{
 const {objects,bad}=lines(text),build=new Builder();
 let sourceId='',cwd:string|null=null,startedAt=0;
 for(const line of objects){
  const type=str(line.type),payload=isObject(line.payload)?line.payload:null;
  if(type==='session_meta'&&payload){sourceId=str(payload.id)||str(payload.session_id)||sourceId;cwd=str(payload.cwd)||cwd;startedAt=time(payload.timestamp,startedAt);continue;}
  // Older rollouts write the item itself as the line; newer ones wrap it as response_item.payload.
  const item=type==='response_item'&&payload?payload:(!payload&&['message','function_call','function_call_output','custom_tool_call','custom_tool_call_output','local_shell_call'].includes(type)?line:null);
  if(!item)continue;
  const kind=str(item.type),at=time(line.timestamp,Date.now());
  if(!startedAt)startedAt=at;
  if(kind==='message'){
   const role=str(item.role),content=Array.isArray(item.content)?item.content:[],joined=content.map(block=>isObject(block)?str(block.text):'').filter(Boolean).join('\n');
   if(role==='user'&&!injected.test(joined))build.user(joined,at);
   else if(role==='assistant')build.assistant(joined);
  }else if(kind==='function_call'||kind==='custom_tool_call'||kind==='local_shell_call'){
   let input:unknown=item.arguments??item.input??item.action;
   if(typeof input==='string'&&kind==='function_call'){try{input=JSON.parse(input) as unknown;}catch{/* keep the raw text */}}
   build.call(str(item.call_id)||str(item.id),str(item.name)||(kind==='local_shell_call'?'shell':kind),input);
  }else if(kind==='function_call_output'||kind==='custom_tool_call_output'){
   const output=resultText(item.output);
   build.result(str(item.call_id),output,/\bexit_code["\s:]+[1-9]/.test(output)||/Process exited with code [1-9]/.test(output));
  }
 }
 if(!build.turns.length)return null;
 return {source:'codex',sourceId,title:oneLine(build.turns[0]!.prompt,80),cwd,startedAt:startedAt||Date.now(),turns:build.turns.slice(0,importLimits.turns),skippedLines:bad};
}

/** Parses a file's text as whichever of the two formats it is; null when it holds no conversation. */
export function parseSessionFile(text:string):ImportedConversation|null{
 const head=text.slice(0,4000);
 const codex=/"type"\s*:\s*"(?:session_meta|response_item)"/.test(head)||/"type"\s*:\s*"message"[^\n]*"role"/.test(head)&&!/"sessionId"/.test(head);
 return codex?parseCodex(text):parseClaudeCode(text)??parseCodex(text);
}

export interface ImportCandidate {path:string;source:ImportSource;bytes:number;modifiedAt:string}
/** `.jsonl` files at a path (the file itself, or a folder searched up to four levels deep, newest first). */
export async function findSessionFiles(path:string,limit:number=importLimits.files):Promise<ImportCandidate[]>{
 const root=resolve(path),found:ImportCandidate[]=[];
 const info=await stat(root).catch(()=>null);
 if(!info)throw new AppError('not_found','파일이나 폴더를 찾을 수 없습니다: '+path,404);
 const add=async(file:string,size:number,mtime:Date)=>{found.push({path:file,source:file.includes(sep+'.codex'+sep)||/rollout-/.test(file)?'codex':'claude-code',bytes:size,modifiedAt:mtime.toISOString()});};
 if(info.isFile()){
  if(!root.endsWith('.jsonl'))throw new AppError('invalid_input','.jsonl 세션 파일만 가져올 수 있습니다.',422);
  await add(root,info.size,info.mtime);return found;
 }
 const walk=async(dir:string,depth:number)=>{
  for(const entry of await readdir(dir,{withFileTypes:true}).catch(()=>[])){
   const full=join(dir,entry.name);
   if(entry.isDirectory()){if(depth<4&&entry.name!=='subagents'&&entry.name!=='node_modules')await walk(full,depth+1);}
   else if(entry.isFile()&&entry.name.endsWith('.jsonl')&&!entry.name.startsWith('agent-')&&entry.name!=='session_index.jsonl'){const file=await stat(full).catch(()=>null);if(file)await add(full,file.size,file.mtime);}
  }
 };
 await walk(root,0);
 return found.sort((a,b)=>b.modifiedAt.localeCompare(a.modifiedAt)).slice(0,limit);
}
/** Reads a session file (never writes it); refuses ones that are too big or hold no conversation. */
export async function readSessionFile(path:string):Promise<ImportedConversation>{
 const handle=await open(path,'r').catch(()=>{throw new AppError('not_found','파일을 열 수 없습니다: '+path,404);});
 try{
  const info=await handle.stat();
  if(!info.isFile())throw new AppError('invalid_input','일반 파일이 아닙니다: '+path,422);
  if(info.size>importLimits.fileBytes)throw new AppError('invalid_input','세션 파일이 너무 큽니다(최대 '+importLimits.fileBytes/1024/1024+'MB): '+path,422);
  const parsed=parseSessionFile(await handle.readFile('utf8'));
  if(!parsed)throw new AppError('invalid_input','대화를 찾을 수 없는 파일입니다(Claude Code·Codex 세션 JSONL이 아님): '+path,422);
  return parsed;
 }finally{await handle.close();}
}
/** True when `path` (after links are resolved) lies inside one of `roots`. */
export async function insideRoots(path:string,roots:readonly string[]):Promise<boolean>{
 const real=await realpath(path).catch(()=>null);
 if(!real)return false;
 for(const root of roots){const base=await realpath(root).catch(()=>null);if(base&&(real===base||real.startsWith(base+sep)))return true;}
 return false;
}
