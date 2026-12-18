import {open,readFile,stat} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {compactionSaved,compactionTotals,type NativeCompactionEntry} from '@agent-os/contracts/native-compaction';
import {NativeContextReport,type NativeContextPart,type NativeContextPartKey} from '@agent-os/contracts/native-context';
import {summaryNote} from './native-compaction.ts';
import type {InstructionsResult} from './native-instructions.ts';

/**
 * The chat side panel's view of a conversation's context (GET /api/native-agent/sessions/:id/context): what the next model request
 * carries, part by part. Sizes are guessed the way native-compaction guesses them (UTF-8 bytes / 3, a picture 1500 tokens, 4 per
 * message); the provider's own count, when the conversation has one, is the total the parts are scaled to.
 */
const bytesPerToken=3,imageTokens=1500,perMessage=4;
const tokensOf=(text:string)=>Math.ceil(Buffer.byteLength(text)/bytesPerToken);
const summaryHead=summaryNote('');
const labels:Record<NativeContextPartKey,string>={
 messages:'메시지',toolResults:'도구 호출·결과',images:'첨부(이미지)',summary:'요약(압축본)',
 system:'시스템 프롬프트',tools:'기본 도구',memoryTools:'메모리 도구 (Agent Vault)',extraTools:'확장 도구',memory:'메모리 지침',
};
interface ToolDefinition {name:string;description?:string;parameters?:unknown}
type Block={type:string;text?:string;thinking?:string;arguments?:unknown;name?:string};
const blocks=(message:AgentMessage):Block[]=>{
 const content=(message as {content?:unknown}).content;
 return typeof content==='string'?[{type:'text',text:content}]:Array.isArray(content)?content as Block[]:[];
};
/** A tool definition as the model is sent it, in the same measure the run uses for its standing overhead. */
export const toolTokens=(tool:ToolDefinition)=>Math.ceil(JSON.stringify({name:tool.name,description:tool.description,parameters:tool.parameters}).length/bytesPerToken);

/** Splits a transcript into what the owner and the agent said, tool calls with their results, pictures and the compaction summary. */
export type ConversationParts=Record<'messages'|'toolResults'|'images'|'summary',{tokens:number;count:number}>;
export function conversationParts(messages:readonly AgentMessage[]):ConversationParts{
 const parts={messages:{tokens:0,count:0},toolResults:{tokens:0,count:0},images:{tokens:0,count:0},summary:{tokens:0,count:0}};
 for(const message of messages){
  if(message.role==='system')continue;
  const list=blocks(message);
  // A reply that only calls tools belongs with the tool calls; `count` is messages that say something, and tool calls made.
  let home:keyof typeof parts=message.role==='toolResult'||list.length>0&&list.every(block=>block.type==='toolCall')?'toolResults':'messages';
  for(const block of list){
   if(block.type==='image'){parts.images.tokens+=imageTokens;parts.images.count++;continue;}
   const text=block.text??block.thinking??(block.type==='toolCall'?JSON.stringify(block.arguments)??'':'');
   if(block.type==='text'&&message.role==='user'&&text.startsWith(summaryHead)){parts.summary.tokens+=tokensOf(text);parts.summary.count++;home='summary';continue;}
   const target=block.type==='toolCall'?'toolResults':message.role==='toolResult'?'toolResults':'messages';
   parts[target].tokens+=tokensOf(text)+(block.type==='toolCall'?tokensOf(block.name??''):0);
   if(block.type==='toolCall')parts.toolResults.count++;
  }
  parts[home].tokens+=perMessage;
  if(home==='messages')parts.messages.count++;
 }
 return parts;
}

/** Rounds `values` scaled to add up to exactly `total` (largest remainder), keeping zeros at zero. */
export function scaleTo(values:readonly number[],total:number):number[]{
 const sum=values.reduce((a,b)=>a+b,0);
 if(sum<=0||total<=0)return values.map(()=>0);
 const exact=values.map(value=>value*total/sum),floors=exact.map(Math.floor);
 let left=total-floors.reduce((a,b)=>a+b,0);
 const order=exact.map((value,index)=>({index,rest:value-floors[index]!})).filter(item=>values[item.index]!>0).sort((a,b)=>b.rest-a.rest);
 for(let i=0;left>0&&order.length;i=(i+1)%order.length,left--)floors[order[i]!.index]!++;
 return floors;
}

export interface ContextInput {
 sessionId:string|null;
 system:string;
 /** The Agent Vault guide added to the system prompt when the vault is connected (recalled notes vary per request and are not counted). */
 memoryGuide:string;
 tools:{builtin:readonly ToolDefinition[];memory:readonly ToolDefinition[];extra:readonly ToolDefinition[]};
 browser:boolean;
 /** The conversation, or its parts already measured (conversationParts: the service keeps them per saved transcript). */
 messages?:readonly AgentMessage[];conversation?:ConversationParts;
 /** The newest provider count of the conversation (0 or undefined: none, or the context was just cleared). */
 measured?:number|undefined;
 contextWindow:number;
 model:{id:string;name:string|null}|null;
 threshold:number;auto:boolean;
 compactions:readonly NativeCompactionEntry[];
 workspace:NativeContextReport['workspace'];
}
export function contextReport(input:ContextInput):NativeContextReport{
 const conversation=input.conversation??conversationParts(input.messages??[]);
 const tool=(list:readonly ToolDefinition[])=>({tokens:list.reduce((sum,item)=>sum+toolTokens(item),0),count:list.length,items:list.map(item=>({name:item.name,tokens:toolTokens(item)}))});
 const raw:{key:NativeContextPartKey;group:'standing'|'conversation';tokens:number;count:number;items?:{name:string;tokens:number}[]}[]=[
  {key:'messages',group:'conversation',...conversation.messages},
  {key:'toolResults',group:'conversation',...conversation.toolResults},
  {key:'images',group:'conversation',...conversation.images},
  {key:'summary',group:'conversation',...conversation.summary},
  {key:'system',group:'standing',tokens:tokensOf(input.system),count:1},
  {key:'tools',group:'standing',...tool(input.tools.builtin)},
  {key:'memoryTools',group:'standing',...tool(input.tools.memory)},
  {key:'extraTools',group:'standing',...tool(input.tools.extra)},
  {key:'memory',group:'standing',tokens:input.memoryGuide?tokensOf(input.memoryGuide):0,count:input.memoryGuide?1:0},
 ];
 const estimate=raw.reduce((sum,part)=>sum+part.tokens,0),measured=(input.measured??0)>0;
 const total=measured?input.measured!:estimate,scaled=measured?scaleTo(raw.map(part=>part.tokens),total):raw.map(part=>part.tokens);
 // A tool list keeps its own estimates per tool; only the part's total is scaled.
 const parts:NativeContextPart[]=raw.map((part,index)=>({key:part.key,label:labels[part.key],group:part.group,tokens:scaled[index]!,count:part.count,...part.items?{items:part.items}:{}}));
 const window=input.contextWindow,thresholdTokens=Math.round(window*input.threshold);
 const free=window?Math.max(0,thresholdTokens-total):0,buffer=window?Math.max(0,window-Math.max(thresholdTokens,total)):0;
 const totals=compactionTotals(input.compactions),last=[...input.compactions].reverse().find(entry=>entry.kind==='done');
 return NativeContextReport.parse({
  sessionId:input.sessionId,estimated:true,measured,contextTokens:total,contextWindow:window,model:input.model,parts,
  compaction:{threshold:input.threshold,auto:input.auto,thresholdTokens,bufferTokens:buffer,freeTokens:free,count:totals.count,failed:totals.failed,
   last:last&&last.kind==='done'?{at:last.record.at??last.at,trigger:last.record.trigger??'auto',contextBefore:last.record.contextBefore,contextAfter:last.record.contextAfter,savedPercent:compactionSaved(last.record),summarizedMessages:last.record.summarizedMessages}:null},
  tools:{builtin:input.tools.builtin.map(item=>item.name),memory:input.tools.memory.map(item=>item.name),extra:input.tools.extra.map(item=>item.name),browser:input.browser},
  workspace:input.workspace,
 });
}

/** The git repository a directory is in (walking up), with its checked-out branch; null outside a repository. Reads files only. */
export async function gitInfo(directory:string):Promise<NativeContextReport['workspace']['git']>{
 let current=resolve(directory);
 for(let depth=0;depth<40;depth++){
  const dotGit=join(current,'.git');
  const kind=await stat(dotGit).then(value=>value.isDirectory()?'dir':value.isFile()?'file':null,()=>null);
  if(kind){
   let gitDir=dotGit;
   if(kind==='file'){
    // A worktree or submodule: `.git` names the real git directory.
    const pointer=/^gitdir:\s*(.+)$/m.exec(await readFile(dotGit,'utf8').catch(()=>''))?.[1]?.trim();
    if(!pointer)return null;
    gitDir=isAbsolute(pointer)?pointer:resolve(current,pointer);
   }
   const head=(await readFile(join(gitDir,'HEAD'),'utf8').catch(()=>'')).trim();
   if(!head)return null;
   const ref=/^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1];
   return ref?{root:current,branch:ref.slice(0,255),detached:false}:{root:current,branch:head.slice(0,12),detached:true};
  }
  const parent=dirname(current);
  if(parent===current)return null;
  current=parent;
 }
 return null;
}

/**
 * The instruction files a run's prompt gets (native-instructions.ts InstructionLoader.load), for the side panel: each with what of it
 * went in and the start of that text; the state says the total, the limit, what was skipped, the output style and the owner's own.
 */
export function instructionsReport(result:InstructionsResult,personal:{outputStyle:string;userInstructions:boolean}):{instructions:NativeContextReport['workspace']['instructions'];instructionState:NonNullable<NativeContextReport['workspace']['instructionState']>}{
 return {
  instructions:result.files.slice(0,40).map(file=>({name:file.name.slice(0,100),path:file.path,bytes:file.bytes,preview:file.text.slice(0,previewChars),truncated:file.truncated||file.text.length>previewChars,injectedBytes:file.injectedBytes,scope:file.scope,trust:file.trust,...file.importedFrom?{importedFrom:file.importedFrom}:{}})),
  instructionState:{enabled:result.enabled,bytes:result.bytes,limitBytes:result.limitBytes,truncated:result.truncated,skipped:result.skipped.slice(0,40),outputStyle:personal.outputStyle.slice(0,60),userInstructions:personal.userInstructions},
 };
}

const instructionFiles=['AGENTS.md','CLAUDE.md'],previewChars=4000;
/** Project instruction files at the top of the workspace, each with the start of its text. */
export async function instructionsIn(directory:string):Promise<NativeContextReport['workspace']['instructions']>{
 const found=await Promise.all(instructionFiles.map(async name=>{
  const path=join(directory,name);
  const info=await stat(path).catch(()=>null);
  if(!info?.isFile())return null;
  const file=await open(path,'r').catch(()=>null);
  if(!file)return null;
  try{
   const buffer=Buffer.alloc(Math.min(info.size,previewChars*4));
   const {bytesRead}=await file.read(buffer,0,buffer.length,0);
   const text=buffer.subarray(0,bytesRead).toString('utf8').replace(/\uFFFD+$/,'');
   return {name,path,bytes:info.size,preview:text.slice(0,previewChars),truncated:info.size>bytesRead||text.length>previewChars};
  }finally{await file.close();}
 }));
 return found.filter(item=>item!==null);
}
