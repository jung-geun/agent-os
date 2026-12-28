import type {ModelStreamEvent} from '@agent-os/contracts';
import {agyMcpServer} from './antigravity-mcp.ts';

export const record=(value:unknown):Record<string,unknown>=>value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
export const str=(value:unknown)=>typeof value==='string'?value:'';
export const agyCount=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=1_000_000_000?Math.round(value):undefined;
export function agyLine(line:string){
 if(!line.trimStart().startsWith('{'))return {};
 try{return record(JSON.parse(line));}catch{return {};}
}

/** agy counts the cache inside input_tokens, and thinking inside output_tokens. Pi counts cache separately. */
export function agyUsage(value:unknown){
 const u=record(value),read=agyCount(u.input_tokens??u.inputTokens)??0,output=agyCount(u.output_tokens??u.outputTokens)??0;
 const cacheRead=agyCount(u.cache_read_tokens??u.cacheReadTokens)??0,reasoningTokens=agyCount(u.thinking_tokens??u.thinkingTokens);
 return {input:Math.max(0,read-cacheRead),output,cacheRead,cacheWrite:0,totalTokens:agyCount(u.total_tokens??u.totalTokens)??(read+output),
  ...reasoningTokens!==undefined?{reasoningTokens}:{},cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
}
export type AgyUsage=ReturnType<typeof agyUsage>;
export type AgyProgress=
 | {type:'agy.interim';text:string;childStatus?:true}
 | {type:'agy.tool_start';toolCallId:string;name:string;input:string}
 | {type:'agy.tool_result';toolCallId:string;name:string;isError:boolean;durationMs:number|null;summary:string}
 | {type:'agy.usage';usage:AgyUsage;turns:number;contextTokens?:number;final?:true;includedSteers?:string[]};
export const isAgyProgress=(event:ModelStreamEvent):event is AgyProgress=>['agy.interim','agy.tool_start','agy.tool_result','agy.usage'].includes(event.type);

const qualifier=new RegExp(`^(?:mcp__${agyMcpServer}__|mcp_${agyMcpServer}_|mcp\\(${agyMcpServer}/|(?:mcp[/:._-])?${agyMcpServer}[/:.])`,'i');
function agentOsMcp(names:string[],info:Record<string,unknown>,step:Record<string,unknown>,offered:readonly string[]){
 if(!offered.length)return false;
 const isServer=(value:unknown)=>str(value).toLowerCase()===agyMcpServer;
 return names.some(value=>qualifier.test(value))||
  [info.server,info.server_name,info.mcp_server,step.server_name,step.mcp_server,record(info.mcp).server].some(isServer);
}
const maxSteps=512;
/** One state machine per CLI process; raw summaries are handed to the native journal to redact before clipping. */
export function agySteps(prefix:string,offered:readonly string[],push:(event:AgyProgress|string)=>void){
 const tools=new Map<number,{name:string;done:boolean}>(),measured=new Set<number>(),mcp=new Set<number>();
 let segment='',statusSegment='',said='',usage=agyUsage(null),hasUsage=false,turns=1,activity=false,contextTokens:number|undefined;
 // Several tools can follow one paragraph. Don't discard it just because the first one reads status.
 const finishStatus=(childStatus=true)=>{
  if(statusSegment)push({type:'agy.interim',text:statusSegment,...childStatus?{childStatus:true}:{}});
  statusSegment='';
 };
 const read=(line:string)=>{
  const event=agyLine(line);
  if(event.event==='init'||event.event==='step_update'||event.event==='result'&&record(event.result).status==='SUCCESS')activity=true;
  if(event.event!=='step_update')return;
  const step=record(event.step_update),index=agyCount(step.step_index),state=str(step.state);
  if(step.step_type==='agent_response'){
   const delta=str(step.text_delta);if(delta){finishStatus();segment+=delta;said+=delta;push(delta);}
   if(state!=='DONE'||index===undefined||measured.has(index)||measured.size>=maxSteps||!Object.keys(record(step.usage)).length)return;
   measured.add(index);hasUsage=true;turns=Math.max(turns,agyCount(step.num_turns)??1);
   const next=agyUsage(step.usage);
   usage={...usage,input:usage.input+next.input,output:usage.output+next.output,cacheRead:usage.cacheRead+next.cacheRead,totalTokens:usage.totalTokens+next.totalTokens,
    ...next.reasoningTokens!==undefined?{reasoningTokens:(usage.reasoningTokens??0)+next.reasoningTokens}:{}};
   // CLI result usage covers the whole reply. For context, only the most recent model step's input is a measurement.
   const stepUsage=record(step.usage);
   contextTokens=agyCount(stepUsage.input_tokens??stepUsage.inputTokens);
   push({type:'agy.usage',usage,turns,...contextTokens===undefined?{}:{contextTokens}});
   return;
  }
  if(step.step_type!=='tool'||index===undefined||!['ACTIVE','DONE','ERROR','FAILED','CANCELLED','ABORTED'].includes(state))return;
  const info=record(step.tool_info),name=str(step.tool_name)||str(info.name),id=prefix+index;
  let tool=tools.get(index);
  if(mcp.has(index))return;
  if(!tool){
   if(tools.size+mcp.size>=maxSteps||!name)return;
   const names=[name,str(info.name),str(step.tool_name)],owned=agentOsMcp(names,info,step,offered);
   const childStatus=owned&&names.some(value=>/^(?:wait_agent|list_agents)\)?$/.test(value.replace(qualifier,'')));
   if(!childStatus)finishStatus(false);
   if(segment.trim()){
    if(childStatus)statusSegment=segment;
    else push({type:'agy.interim',text:segment});
   }
   segment='';
   if(owned){mcp.add(index);return;}
   tool={name,done:false};tools.set(index,tool);
   push({type:'agy.tool_start',toolCallId:id,name,input:info.parameters===undefined?'':(JSON.stringify(info.parameters)??'')});
  }
  if(state==='ACTIVE'||tool.done)return;
  tool.done=true;
  const duration=typeof step.duration_seconds==='number'?agyCount(step.duration_seconds*1000):undefined;
  const output=info.output??step.output??info.error??step.error;
  push({type:'agy.tool_result',toolCallId:id,name:tool.name,isError:state!=='DONE'||step.is_error===true||info.is_error===true||!!(info.error??step.error),
   durationMs:duration??null,summary:typeof output==='string'?output:JSON.stringify(output)??''});
 };
 return {read,finishStatus,get segment(){return segment;},get said(){return said;},get activity(){return activity;},get measured(){return hasUsage?usage:undefined;},get turns(){return turns;},get contextTokens(){return contextTokens;},
  unfinished:()=>[...tools].filter(([,tool])=>!tool.done).map(([index,tool]):AgyProgress=>({type:'agy.tool_result',toolCallId:prefix+index,name:tool.name,isError:true,durationMs:null,summary:'CLI가 이 도구의 완료를 보고하지 않았습니다.'}))};
}
