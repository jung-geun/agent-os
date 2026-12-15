import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {ModelSpec,ModelStreamEvent,ModelStreamRequest} from '@agent-os/contracts';
import {nativeAttachmentLimits} from '@agent-os/contracts/native-agent';

/*
 * Wire formats of the LLM router (llm-router.ts, openai-compat-routes.ts).
 *
 * Both public formats are read into one neutral request (RouterRequest) and sent to the provider worker as the host's
 * ModelStreamRequest (pi-ai Context: systemPrompt, messages user/assistant/toolResult, tools). Whatever provider serves it, the
 * worker speaks the provider's own wire protocol; the answer comes back as pi-ai stream events and is written in the format the
 * caller used (OpenAI chat.completion(.chunk) or Anthropic message / SSE events). So an Anthropic-format request can be served by
 * an OpenAI connection and the other way round.
 *
 *   OpenAI chat.completions          neutral                         Anthropic messages
 *   system / developer messages  →   system (joined)             ←   system (string or text blocks)
 *   user text / image_url data:  →   user parts                  ←   user text / image (base64 source)
 *   assistant content+tool_calls →   assistant text + toolCalls  ←   assistant text / tool_use blocks
 *   role "tool" (tool_call_id)   →   tool result                 ←   user tool_result blocks (tool_use_id)
 *   tools[].function             →   tools {name,description,parameters} ← tools[] {name,description,input_schema}
 *   max_(completion_)tokens, temperature, stop, reasoning_effort  ←→  max_tokens, temperature, stop_sequences, thinking
 *
 * Not carried: top_p / top_k / penalties / seed (the host stream options have no such field; ignored), forced tool choice
 * (`required`, a named function, Anthropic `any`/`tool`: refused 400 — only auto and none), stop sequences are applied here
 * (StopScanner: the output is cut at the first match and the upstream request is stopped), thinking blocks are not returned.
 */

// ---- errors (one class for both formats; each route writes it in its own shape) ----
export type RouteErrorType='invalid_request_error'|'authentication_error'|'permission_error'|'not_found_error'|'rate_limit_error'|'server_error'|'overloaded_error';
export class RouteError extends Error{
 constructor(readonly status:number,message:string,readonly type:RouteErrorType,readonly code:string|null,readonly param:string|null=null,readonly headers:Record<string,string>={}){super(message);}
}
const bad=(message:string,code:string,param:string|null=null)=>new RouteError(400,message,'invalid_request_error',code,param);
/** Anthropic's error type for a status / OpenAI-style type. */
export function anthropicErrorType(error:RouteError):string{
 if(error.status===413)return 'request_too_large';
 if(error.type==='server_error')return error.status===529||error.code==='upstream_overloaded'?'overloaded_error':'api_error';
 return error.type;
}

// ---- the neutral request ----
export type ImageMime='image/png'|'image/jpeg'|'image/gif'|'image/webp';
export type RouterPart={type:'text';text:string}|{type:'image';data:string;mimeType:ImageMime};
export interface RouterToolCall {id:string;name:string;arguments:Record<string,unknown>}
export type RouterMessage=
 |{role:'user';content:RouterPart[]}
 |{role:'assistant';text:string;toolCalls:RouterToolCall[]}
 |{role:'tool';toolCallId:string;toolName:string;content:RouterPart[];isError:boolean};
export interface RouterTool {name:string;description:string;parameters:Record<string,unknown>}
export type Reasoning='minimal'|'low'|'medium'|'high';
export interface RouterRequest {
 model:string;system:string;messages:RouterMessage[];tools:RouterTool[];
 maxTokens?:number|undefined;temperature?:number|undefined;stop:string[];reasoning?:Reasoning|undefined;
 stream:boolean;includeUsage:boolean;
}
export const hasImages=(request:RouterRequest)=>request.messages.some(message=>message.role!=='assistant'&&message.content.some(part=>part.type==='image'));

const imageBytes=nativeAttachmentLimits.bytes,maxImages=nativeAttachmentLimits.perMessage;
const mimes=['image/png','image/jpeg','image/gif','image/webp'] as const;
const toolName=z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/,'도구 이름에는 영문·숫자와 _ . : - 만 쓸 수 있습니다');
const Schema=z.record(z.string(),z.unknown());
const present=(value:unknown)=>value!==undefined&&value!==null&&!(Array.isArray(value)&&value.length===0);

class Images{
 private count=0;
 take(data:string,mimeType:string,param:string):RouterPart{
  if(!(mimes as readonly string[]).includes(mimeType))throw bad('이미지는 png·jpeg·gif·webp만 받습니다.','invalid_image',param);
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw bad('이미지 데이터는 base64여야 합니다.','invalid_image',param);
  if(Math.floor(data.length*3/4)>imageBytes)throw bad('이미지 하나는 '+Math.round(imageBytes/1048576)+' MB 이하여야 합니다.','image_too_large',param);
  if(++this.count>maxImages)throw bad('이미지는 요청당 '+maxImages+'개까지입니다.','too_many_images',param);
  return {type:'image',data,mimeType:mimeType as ImageMime};
 }
 dataUrl(url:string,param:string):RouterPart{
  const match=/^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url.trim());
  if(!match)throw bad('image_url은 base64 data URL(data:image/png|jpeg|gif|webp;base64,…)만 받습니다. 외부 URL은 가져오지 않습니다.','invalid_image_url',param);
  return this.take(match[2]!,match[1]!,param);
 }
}
function toolArguments(text:unknown,param:string):Record<string,unknown>{
 if(text&&typeof text==='object'&&!Array.isArray(text))return text as Record<string,unknown>;
 if(typeof text!=='string')throw bad('tool 호출 arguments는 JSON 객체 문자열이어야 합니다.','invalid_tool_call',param);
 if(!text.trim())return {};
 let value:unknown;
 try{value=JSON.parse(text);}catch{throw bad('tool 호출 arguments가 올바른 JSON이 아닙니다.','invalid_tool_call',param);}
 if(!value||typeof value!=='object'||Array.isArray(value))throw bad('tool 호출 arguments는 JSON 객체여야 합니다.','invalid_tool_call',param);
 return value as Record<string,unknown>;
}

// ---- OpenAI chat.completions ----
const TextPart=z.object({type:z.literal('text'),text:z.string()}).loose();
const ImagePart=z.object({type:z.literal('image_url'),image_url:z.union([z.string(),z.object({url:z.string(),detail:z.string().optional()}).loose()])}).loose();
const OpenAiContent=z.union([z.string(),z.array(z.union([TextPart,ImagePart])).max(200)]).nullable();
const OpenAiToolCall=z.object({id:z.string().min(1).max(200),type:z.literal('function').optional(),function:z.object({name:toolName,arguments:z.unknown().optional()}).loose()}).loose();
const OpenAiMessage=z.object({role:z.enum(['system','developer','user','assistant','tool','function']),content:OpenAiContent.optional(),name:z.string().max(200).optional(),tool_calls:z.array(OpenAiToolCall).max(128).nullable().optional(),function_call:z.unknown().optional(),tool_call_id:z.string().max(200).optional()}).loose();
const nullableInt=z.number().int().positive().nullable().optional();
export const OpenAiChatRequest=z.object({
 model:z.string().trim().min(1).max(400),messages:z.array(OpenAiMessage).min(1).max(1000),
 stream:z.boolean().nullable().optional(),stream_options:z.object({include_usage:z.boolean().optional()}).loose().nullable().optional(),
 max_tokens:nullableInt,max_completion_tokens:nullableInt,temperature:z.number().min(0).max(2).nullable().optional(),n:z.number().int().nullable().optional(),
 stop:z.union([z.string().min(1).max(200),z.array(z.string().min(1).max(200)).max(4)]).nullable().optional(),
 tools:z.array(z.object({type:z.string(),function:z.object({name:toolName,description:z.string().max(100_000).optional(),parameters:Schema.optional(),strict:z.boolean().nullable().optional()}).loose().optional()}).loose()).max(256).nullable().optional(),
 tool_choice:z.unknown().optional(),functions:z.unknown().optional(),function_call:z.unknown().optional(),parallel_tool_calls:z.unknown().optional(),
 reasoning_effort:z.enum(['minimal','low','medium','high']).nullable().optional(),
 response_format:z.object({type:z.string()}).loose().nullable().optional(),
}).loose();
export type OpenAiChatRequest=z.infer<typeof OpenAiChatRequest>;

/** Whether the request uses tools at all (the agent model "agentos" refuses them: it has its own). */
export const openAiUsesTools=(input:OpenAiChatRequest)=>present(input.tools)||present(input.functions)||present(input.tool_choice)&&input.tool_choice!=='none'||present(input.function_call)&&input.function_call!=='none'
 ||input.messages.some(message=>message.role==='tool'||message.role==='function'||present(message.tool_calls)||present(message.function_call));

export function fromOpenAi(input:OpenAiChatRequest):RouterRequest{
 if(input.n!==undefined&&input.n!==null&&input.n!==1)throw bad('n은 1만 지원합니다.','unsupported_parameter','n');
 if(input.response_format&&input.response_format.type!=='text')throw bad('response_format은 text만 지원합니다.','unsupported_parameter','response_format');
 if(present(input.functions)||present(input.function_call))throw bad('구형 functions / function_call은 지원하지 않습니다. tools와 tool_choice를 쓰세요.','unsupported_parameter','functions');
 const choice=input.tool_choice;
 if(present(choice)&&choice!=='auto'&&choice!=='none')throw bad('tool_choice는 "auto"와 "none"만 지원합니다 (required·특정 함수 강제는 지원하지 않음).','unsupported_parameter','tool_choice');
 const tools:RouterTool[]=[];
 for(const [index,tool] of (input.tools??[]).entries()){
  if(tool.type!=='function'||!tool.function)throw bad('tools에는 type "function"만 넣을 수 있습니다.','unsupported_parameter','tools.'+index+'.type');
  tools.push({name:tool.function.name,description:tool.function.description??'',parameters:tool.function.parameters??{type:'object',properties:{}}});
 }
 const images=new Images(),system:string[]=[],messages:RouterMessage[]=[];
 const names=new Map<string,string>();
 for(const [index,message] of input.messages.entries()){
  const at='messages.'+index,content=message.content??'';
  const parts=(allowImages:boolean):RouterPart[]=>typeof content==='string'?(content?[{type:'text',text:content}]:[]):content.map((part,partIndex):RouterPart=>{
   if(part.type==='text')return {type:'text',text:part.text};
   if(!allowImages)throw bad('이미지는 user 메시지에만 넣을 수 있습니다.','invalid_image_url',at+'.content.'+partIndex);
   return images.dataUrl(typeof part.image_url==='string'?part.image_url:part.image_url.url,at+'.content.'+partIndex+'.image_url');
  });
  const text=()=>parts(false).map(part=>part.type==='text'?part.text:'').join('\n');
  switch(message.role){
   case 'system':case 'developer':{const value=text();if(value)system.push(value);break;}
   case 'user':messages.push({role:'user',content:parts(true)});break;
   case 'assistant':{
    const calls=(message.tool_calls??[]).map((call,callIndex):RouterToolCall=>{
     const value={id:call.id,name:call.function.name,arguments:toolArguments(call.function.arguments??'{}',at+'.tool_calls.'+callIndex+'.function.arguments')};
     names.set(call.id,call.function.name);
     return value;
    });
    messages.push({role:'assistant',text:text(),toolCalls:calls});
    break;
   }
   case 'tool':{
    const id=message.tool_call_id;
    if(!id)throw bad('role "tool" 메시지에는 tool_call_id가 필요합니다.','invalid_tool_message',at+'.tool_call_id');
    const name=names.get(id);
    if(!name)throw bad('tool_call_id "'+id.slice(0,80)+'"에 맞는 앞선 assistant tool_calls가 없습니다.','invalid_tool_message',at+'.tool_call_id');
    messages.push({role:'tool',toolCallId:id,toolName:name,content:parts(false),isError:false});
    break;
   }
   default:throw bad('role "function"(구형)은 지원하지 않습니다. role "tool"을 쓰세요.','unsupported_parameter',at+'.role');
  }
 }
 const stop=input.stop===undefined||input.stop===null?[]:typeof input.stop==='string'?[input.stop]:input.stop;
 const maxTokens=input.max_completion_tokens??input.max_tokens??undefined;
 return {model:input.model,system:system.join('\n\n'),messages,tools:choice==='none'?[]:tools,maxTokens,
  temperature:typeof input.temperature==='number'?input.temperature:undefined,stop,reasoning:input.reasoning_effort??undefined,
  stream:input.stream===true,includeUsage:input.stream_options?.include_usage===true};
}

// ---- Anthropic messages ----
const AnthropicText=z.object({type:z.literal('text'),text:z.string()}).loose();
const AnthropicImage=z.object({type:z.literal('image'),source:z.object({type:z.string(),media_type:z.string().optional(),data:z.string().optional(),url:z.string().optional()}).loose()}).loose();
const AnthropicToolUse=z.object({type:z.literal('tool_use'),id:z.string().min(1).max(200),name:toolName,input:z.unknown()}).loose();
const AnthropicToolResult=z.object({type:z.literal('tool_result'),tool_use_id:z.string().min(1).max(200),content:z.union([z.string(),z.array(z.union([AnthropicText,AnthropicImage])).max(200)]).optional(),is_error:z.boolean().optional()}).loose();
const AnthropicThinking=z.object({type:z.enum(['thinking','redacted_thinking'])}).loose();
const AnthropicOther=z.object({type:z.string()}).loose();
const AnthropicBlock=z.union([AnthropicText,AnthropicImage,AnthropicToolUse,AnthropicToolResult,AnthropicThinking,AnthropicOther]);
export const AnthropicRequest=z.object({
 model:z.string().trim().min(1).max(400),
 max_tokens:z.number().int().positive(),
 system:z.union([z.string(),z.array(z.object({type:z.literal('text'),text:z.string()}).loose()).max(100)]).optional(),
 messages:z.array(z.object({role:z.enum(['user','assistant']),content:z.union([z.string(),z.array(AnthropicBlock).max(1000)])}).loose()).min(1).max(1000),
 stream:z.boolean().optional(),temperature:z.number().min(0).max(1).optional(),top_p:z.number().optional(),top_k:z.number().optional(),
 stop_sequences:z.array(z.string().min(1).max(200)).max(8).optional(),
 tools:z.array(z.object({name:toolName,description:z.string().max(100_000).optional(),input_schema:Schema.optional(),type:z.string().optional()}).loose()).max(256).optional(),
 tool_choice:z.object({type:z.string()}).loose().optional(),
 thinking:z.object({type:z.string(),budget_tokens:z.number().int().optional()}).loose().optional(),
 metadata:z.unknown().optional(),service_tier:z.unknown().optional(),
}).loose();
export type AnthropicRequest=z.infer<typeof AnthropicRequest>;

export function fromAnthropic(input:AnthropicRequest):RouterRequest{
 const choice=input.tool_choice?.type;
 if(choice!==undefined&&choice!=='auto'&&choice!=='none')throw bad('tool_choice는 {"type":"auto"}와 {"type":"none"}만 지원합니다 (any·tool 강제는 지원하지 않음).','unsupported_parameter','tool_choice');
 const tools:RouterTool[]=[];
 for(const [index,tool] of (input.tools??[]).entries()){
  if(tool.type!==undefined&&tool.type!=='custom')throw bad('서버 도구('+tool.type.slice(0,60)+')는 지원하지 않습니다. 직접 정의한 도구(name, input_schema)만 넣으세요.','unsupported_parameter','tools.'+index+'.type');
  tools.push({name:tool.name,description:tool.description??'',parameters:tool.input_schema??{type:'object',properties:{}}});
 }
 const images=new Images(),messages:RouterMessage[]=[],names=new Map<string,string>();
 const system=typeof input.system==='string'?input.system:(input.system??[]).map(block=>block.text).join('\n\n');
 for(const [index,message] of input.messages.entries()){
  const at='messages.'+index;
  const blocks=typeof message.content==='string'?[{type:'text' as const,text:message.content}]:message.content;
  if(message.role==='assistant'){
   let text='';const calls:RouterToolCall[]=[];
   for(const [blockIndex,block] of blocks.entries()){
    if(block.type==='text')text+=(block as z.infer<typeof AnthropicText>).text;
    else if(block.type==='tool_use'){
     const use=AnthropicToolUse.parse(block);
     calls.push({id:use.id,name:use.name,arguments:toolArguments(use.input??{},at+'.content.'+blockIndex+'.input')});
     names.set(use.id,use.name);
    }else if(block.type==='thinking'||block.type==='redacted_thinking')continue;
    else throw bad('assistant 메시지의 "'+block.type.slice(0,40)+'" 블록은 지원하지 않습니다.','unsupported_content',at+'.content.'+blockIndex);
   }
   messages.push({role:'assistant',text,toolCalls:calls});
   continue;
  }
  const user:RouterPart[]=[];
  const image=(block:z.infer<typeof AnthropicImage>,param:string)=>{
   if(block.source.type!=='base64')throw bad('이미지는 base64 source만 받습니다. URL은 가져오지 않습니다.','invalid_image',param);
   return images.take(block.source.data??'',block.source.media_type??'',param);
  };
  for(const [blockIndex,block] of blocks.entries()){
   const param=at+'.content.'+blockIndex;
   if(block.type==='text')user.push({type:'text',text:(block as z.infer<typeof AnthropicText>).text});
   else if(block.type==='image')user.push(image(AnthropicImage.parse(block),param));
   else if(block.type==='tool_result'){
    const result=AnthropicToolResult.parse(block),name=names.get(result.tool_use_id);
    if(!name)throw bad('tool_use_id "'+result.tool_use_id.slice(0,80)+'"에 맞는 앞선 assistant tool_use가 없습니다.','invalid_tool_result',param+'.tool_use_id');
    const content:RouterPart[]=typeof result.content==='string'?[{type:'text',text:result.content}]:(result.content??[]).map((part,partIndex)=>part.type==='text'?{type:'text' as const,text:(part as z.infer<typeof AnthropicText>).text}:image(part as z.infer<typeof AnthropicImage>,param+'.content.'+partIndex));
    // Tool results answer the assistant turn before; text that follows them in the same message becomes the next user turn.
    if(user.length)throw bad('tool_result 블록은 user 메시지의 맨 앞에 와야 합니다.','invalid_tool_result',param);
    messages.push({role:'tool',toolCallId:result.tool_use_id,toolName:name,content,isError:result.is_error===true});
   }else throw bad('"'+block.type.slice(0,40)+'" 블록은 지원하지 않습니다 (text, image, tool_result만).','unsupported_content',param);
  }
  if(user.length)messages.push({role:'user',content:user});
 }
 const budget=input.thinking?.type==='enabled'?input.thinking.budget_tokens??4096:undefined;
 return {model:input.model,system,messages,tools:choice==='none'?[]:tools,maxTokens:input.max_tokens,temperature:input.temperature,stop:input.stop_sequences??[],
  reasoning:budget===undefined?undefined:budget<2048?'low':budget<8192?'medium':'high',stream:input.stream===true,includeUsage:true};
}

/** A rough input-token count (count_tokens): about 4 characters per token for text, tool schemas as JSON, ~1,600 per image. */
export function estimateTokens(request:RouterRequest):number{
 let chars=request.system.length,images=0;
 for(const message of request.messages){
  chars+=8;
  if(message.role==='assistant'){chars+=message.text.length;for(const call of message.toolCalls)chars+=call.name.length+JSON.stringify(call.arguments).length+20;continue;}
  for(const part of message.content){if(part.type==='text')chars+=part.text.length;else images++;}
 }
 for(const tool of request.tools)chars+=tool.name.length+tool.description.length+JSON.stringify(tool.parameters).length+20;
 return Math.max(1,Math.ceil(chars/3.5)+images*1600);
}

// ---- to the host stream request ----
type Spec=z.infer<typeof ModelSpec>;
const zeroUsage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
/** The request as the provider worker takes it, for one candidate model (assistant turns carry its identity). */
export function toModelRequest(request:RouterRequest,spec:Spec,maxTokens:number):ModelStreamRequest{
 const timestamp=Date.now(),messages:unknown[]=[];
 for(const message of request.messages){
  if(message.role==='user'){if(message.content.length)messages.push({role:'user',content:message.content.map(part=>({...part})),timestamp});continue;}
  if(message.role==='tool'){messages.push({role:'toolResult',toolCallId:message.toolCallId,toolName:message.toolName,content:message.content.length?message.content.map(part=>({...part})):[{type:'text',text:''}],isError:message.isError,timestamp});continue;}
  const content=[...message.text?[{type:'text',text:message.text}]:[],...message.toolCalls.map(call=>({type:'toolCall',id:call.id,name:call.name,arguments:call.arguments}))];
  if(!content.length)continue;
  messages.push({role:'assistant',content,api:spec.api,provider:spec.provider,model:spec.id,usage:zeroUsage,stopReason:message.toolCalls.length?'toolUse':'stop',timestamp});
 }
 if(!messages.length)throw bad('user 메시지가 필요합니다.','invalid_request','messages');
 const reasoning=spec.reasoning&&request.reasoning?request.reasoning:undefined;
 return {
  context:{...request.system?{systemPrompt:request.system}:{},messages,...request.tools.length?{tools:request.tools.map(tool=>({name:tool.name,description:tool.description,parameters:tool.parameters}))}:{}},
  options:{maxTokens,...request.temperature!==undefined?{temperature:request.temperature}:{},...reasoning?{reasoning}:{}},
 };
}

// ---- the answer ----
export interface WireUsage {input:number;output:number;cacheRead:number;cacheWrite:number}
const n=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?value:0;
export const usageFrom=(value:unknown):WireUsage=>{const usage=(value&&typeof value==='object'?value:{}) as Record<string,unknown>;return {input:n(usage.input),output:n(usage.output),cacheRead:n(usage.cacheRead),cacheWrite:n(usage.cacheWrite)};};
export type Finish='stop'|'length'|'tool_use'|'stop_sequence';
/** What the encoders are told, in order. Text is already cut at a stop sequence. */
export type OutEvent=
 |{type:'text';delta:string}
 |{type:'tool_start';index:number;id:string;name:string}
 |{type:'tool_delta';index:number;json:string}
 |{type:'tool_end';index:number;id:string;name:string;arguments:Record<string,unknown>;streamed:boolean}
 |{type:'finish';finish:Finish;stopSequence:string|null;usage:WireUsage};

/** Holds back text that may be the start of a stop sequence; reports the first match. */
export class StopScanner{
 private held='';
 constructor(private readonly stops:readonly string[]){}
 push(delta:string):{emit:string;matched:string|null}{
  if(!this.stops.length)return {emit:delta,matched:null};
  const text=this.held+delta;
  let at=-1,matched:string|null=null;
  for(const stop of this.stops){const index=text.indexOf(stop);if(index>=0&&(at<0||index<at)){at=index;matched=stop;}}
  if(matched!==null){this.held='';return {emit:text.slice(0,at),matched};}
  let keep=0;
  for(const stop of this.stops)for(let length=Math.min(stop.length-1,text.length);length>keep;length--)if(text.endsWith(stop.slice(0,length))){keep=length;break;}
  this.held=text.slice(text.length-keep);
  return {emit:text.slice(0,text.length-keep),matched:null};
 }
 flush(){const value=this.held;this.held='';return value;}
}

/**
 * Turns pi-ai stream events into OutEvents. `push` returns what to emit for one event, and whether the answer is complete
 * (done, or a stop sequence matched: the caller then stops the upstream request).
 */
export class Translator{
 private scanner:StopScanner;
 private tools=new Map<number,{index:number;id:string;name:string;json:string;started:boolean}>();
 private nextTool=0;
 private lastUsage:WireUsage={input:0,output:0,cacheRead:0,cacheWrite:0};
 constructor(stops:readonly string[]){this.scanner=new StopScanner(stops);}
 /** The usage of the newest partial message (what a cut-short answer reports). */
 get usage(){return this.lastUsage;}
 push(event:ModelStreamEvent):{out:OutEvent[];complete:boolean}{
  const partial=(event.partial??event.message) as {usage?:unknown;content?:unknown[]}|undefined;
  if(partial?.usage)this.lastUsage=usageFrom(partial.usage);
  const out:OutEvent[]=[];
  switch(event.type){
   case 'text_delta':{
    if(typeof event.delta!=='string'||!event.delta)break;
    const scanned=this.scanner.push(event.delta);
    if(scanned.emit)out.push({type:'text',delta:scanned.emit});
    if(scanned.matched!==null){out.push({type:'finish',finish:'stop_sequence',stopSequence:scanned.matched,usage:this.lastUsage});return {out,complete:true};}
    break;
   }
   case 'toolcall_start':{
    const index=typeof event.contentIndex==='number'?event.contentIndex:-1,block=partial?.content?.[index] as {id?:unknown;name?:unknown}|undefined;
    const tool={index:this.nextTool++,id:typeof block?.id==='string'&&block.id?block.id:'',name:typeof block?.name==='string'?block.name:'',json:'',started:false};
    this.tools.set(index,tool);
    out.push(...this.flushText());
    if(tool.id&&tool.name){tool.started=true;out.push({type:'tool_start',index:tool.index,id:tool.id,name:tool.name});}
    break;
   }
   case 'toolcall_delta':{
    const tool=this.tools.get(typeof event.contentIndex==='number'?event.contentIndex:-1);
    if(!tool||typeof event.delta!=='string'||!event.delta)break;
    tool.json+=event.delta;
    if(tool.started)out.push({type:'tool_delta',index:tool.index,json:event.delta});
    break;
   }
   case 'toolcall_end':{
    const call=event.toolCall as {id?:unknown;name?:unknown;arguments?:unknown}|undefined,key=typeof event.contentIndex==='number'?event.contentIndex:-1;
    let tool=this.tools.get(key);
    if(!tool){tool={index:this.nextTool++,id:'',name:'',json:'',started:false};this.tools.set(key,tool);out.push(...this.flushText());}
    const id=typeof call?.id==='string'&&call.id?call.id:tool.id||'toolu_'+randomUUID().replaceAll('-','').slice(0,24);
    const name=typeof call?.name==='string'&&call.name?call.name:tool.name;
    const args=call?.arguments&&typeof call.arguments==='object'&&!Array.isArray(call.arguments)?call.arguments as Record<string,unknown>:{};
    if(!tool.started){tool.started=true;out.push({type:'tool_start',index:tool.index,id,name});}
    out.push({type:'tool_end',index:tool.index,id,name,arguments:args,streamed:tool.json.length>0});
    this.tools.delete(key);
    break;
   }
   case 'done':{
    const message=event.message as {usage?:unknown;stopReason?:unknown}|undefined;
    if(message?.usage)this.lastUsage=usageFrom(message.usage);
    out.push(...this.flushText());
    const reason=message?.stopReason??event.reason;
    out.push({type:'finish',finish:reason==='length'?'length':reason==='toolUse'?'tool_use':'stop',stopSequence:null,usage:this.lastUsage});
    return {out,complete:true};
   }
   default:break;
  }
  return {out,complete:false};
 }
 private flushText():OutEvent[]{const rest=this.scanner.flush();return rest?[{type:'text',delta:rest}]:[];}
}

/** The upstream error of a pi-ai `error` event: its worker classification (`rate_limit_error (429): …`) and category. */
export function upstreamFailure(event:ModelStreamEvent):{message:string;category:string|undefined;status:number|undefined}{
 const error=(event.error??{}) as {errorMessage?:unknown;errorCode?:unknown};
 const message=typeof error.errorMessage==='string'?error.errorMessage.slice(0,600):'요청이 실패했습니다.';
 const status=/^[a-z_]+ \((\d{3})\):/.exec(message)?.[1];
 return {message,category:typeof error.errorCode==='string'?error.errorCode:undefined,status:status?Number(status):undefined};
}

// ---- writing the answer ----
export interface Collected {text:string;toolCalls:RouterToolCall[];finish:Finish;stopSequence:string|null;usage:WireUsage}
/** Gathers OutEvents into one answer (non-streamed responses). */
export class Collector{
 text='';private calls=new Map<number,RouterToolCall>();private done:Extract<OutEvent,{type:'finish'}>|undefined;
 push(event:OutEvent){
  if(event.type==='text')this.text+=event.delta;
  else if(event.type==='tool_end')this.calls.set(event.index,{id:event.id,name:event.name,arguments:event.arguments});
  else if(event.type==='finish')this.done=event;
 }
 get finished(){return this.done!==undefined;}
 result():Collected{const done=this.done!;return {text:this.text,toolCalls:[...this.calls.entries()].sort((a,b)=>a[0]-b[0]).map(([,call])=>call),finish:done.finish,stopSequence:done.stopSequence,usage:done.usage};}
}
const openAiFinish=(finish:Finish)=>finish==='length'?'length':finish==='tool_use'?'tool_calls':'stop';
const anthropicStop=(finish:Finish)=>finish==='length'?'max_tokens':finish==='tool_use'?'tool_use':finish==='stop_sequence'?'stop_sequence':'end_turn';
export const openAiUsage=(usage:WireUsage)=>{const prompt=usage.input+usage.cacheRead+usage.cacheWrite;return {prompt_tokens:prompt,completion_tokens:usage.output,total_tokens:prompt+usage.output,prompt_tokens_details:{cached_tokens:usage.cacheRead}};};
export const anthropicUsage=(usage:WireUsage)=>({input_tokens:usage.input,output_tokens:usage.output,cache_creation_input_tokens:usage.cacheWrite,cache_read_input_tokens:usage.cacheRead});

export function openAiCompletion(id:string,created:number,model:string,answer:Collected){
 const toolCalls=answer.toolCalls.map(call=>({id:call.id,type:'function' as const,function:{name:call.name,arguments:JSON.stringify(call.arguments)}}));
 return {id,object:'chat.completion',created,model,system_fingerprint:null,
  choices:[{index:0,message:{role:'assistant',content:toolCalls.length&&!answer.text?null:answer.text,refusal:null,...toolCalls.length?{tool_calls:toolCalls}:{}},logprobs:null,finish_reason:openAiFinish(answer.finish)}],
  usage:openAiUsage(answer.usage)};
}
export function anthropicMessage(id:string,model:string,answer:Collected){
 return {id,type:'message',role:'assistant',model,
  content:[...answer.text?[{type:'text',text:answer.text}]:[],...answer.toolCalls.map(call=>({type:'tool_use',id:call.id,name:call.name,input:call.arguments}))],
  stop_reason:anthropicStop(answer.finish),stop_sequence:answer.stopSequence,usage:anthropicUsage(answer.usage)};
}

/** SSE frames of an OpenAI chat.completion.chunk stream. */
export class OpenAiChunks{
 private tools=new Set<number>();
 constructor(private id:string,private created:number,private model:string,private includeUsage:boolean){}
 private chunk(delta:Record<string,unknown>,finish:string|null){return 'data: '+JSON.stringify({id:this.id,object:'chat.completion.chunk',created:this.created,model:this.model,system_fingerprint:null,choices:[{index:0,delta,logprobs:null,finish_reason:finish}],...this.includeUsage?{usage:null}:{}})+'\n\n';}
 start(){return [this.chunk({role:'assistant',content:''},null)];}
 push(event:OutEvent):string[]{
  switch(event.type){
   case 'text':return [this.chunk({content:event.delta},null)];
   case 'tool_start':this.tools.add(event.index);return [this.chunk({tool_calls:[{index:event.index,id:event.id,type:'function',function:{name:event.name,arguments:''}}]},null)];
   case 'tool_delta':return [this.chunk({tool_calls:[{index:event.index,function:{arguments:event.json}}]},null)];
   case 'tool_end':return event.streamed?[]:[this.chunk({tool_calls:[{index:event.index,function:{arguments:JSON.stringify(event.arguments)}}]},null)];
   case 'finish':return [
    this.chunk({},openAiFinish(event.finish)),
    ...this.includeUsage?['data: '+JSON.stringify({id:this.id,object:'chat.completion.chunk',created:this.created,model:this.model,system_fingerprint:null,choices:[],usage:openAiUsage(event.usage)})+'\n\n']:[],
    'data: [DONE]\n\n',
   ];
  }
 }
 error(error:RouteError){return ['data: '+JSON.stringify({error:{message:error.message,type:error.type,param:error.param,code:error.code}})+'\n\n'];}
}

/** SSE events of an Anthropic messages stream: message_start, (content_block_start, deltas, content_block_stop)…, message_delta, message_stop. */
export class AnthropicEvents{
 private block=-1;private open:'text'|'tool'|null=null;private tools=new Map<number,number>();
 constructor(private id:string,private model:string,private inputTokens:number){}
 private frame(type:string,data:Record<string,unknown>){return 'event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n';}
 private close(){if(this.open===null)return [];this.open=null;return [this.frame('content_block_stop',{index:this.block})];}
 start(){return [
  this.frame('message_start',{message:{id:this.id,type:'message',role:'assistant',model:this.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:this.inputTokens,output_tokens:0,cache_creation_input_tokens:0,cache_read_input_tokens:0}}}),
  this.frame('ping',{}),
 ];}
 push(event:OutEvent):string[]{
  const out:string[]=[];
  switch(event.type){
   case 'text':
    if(this.open!=='text'){out.push(...this.close());this.block++;this.open='text';out.push(this.frame('content_block_start',{index:this.block,content_block:{type:'text',text:''}}));}
    out.push(this.frame('content_block_delta',{index:this.block,delta:{type:'text_delta',text:event.delta}}));
    return out;
   case 'tool_start':
    out.push(...this.close());this.block++;this.open='tool';this.tools.set(event.index,this.block);
    out.push(this.frame('content_block_start',{index:this.block,content_block:{type:'tool_use',id:event.id,name:event.name,input:{}}}));
    return out;
   case 'tool_delta':return [this.frame('content_block_delta',{index:this.tools.get(event.index)??this.block,delta:{type:'input_json_delta',partial_json:event.json}})];
   case 'tool_end':
    if(!event.streamed)out.push(this.frame('content_block_delta',{index:this.tools.get(event.index)??this.block,delta:{type:'input_json_delta',partial_json:JSON.stringify(event.arguments)}}));
    if(this.open==='tool'&&this.tools.get(event.index)===this.block)out.push(...this.close());
    return out;
   case 'finish':
    out.push(...this.close());
    out.push(this.frame('message_delta',{delta:{stop_reason:anthropicStop(event.finish),stop_sequence:event.stopSequence},usage:anthropicUsage(event.usage)}));
    out.push(this.frame('message_stop',{}));
    return out;
  }
 }
 error(error:RouteError){return [this.frame('error',{error:{type:anthropicErrorType(error),message:error.message}})];}
}
