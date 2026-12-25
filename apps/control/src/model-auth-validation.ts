import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import type {Context, StreamRequestOptions} from '@agent-os/providers';

/** Reject non-JSON objects before schema parsing can invoke getters or traverse cycles. */
export function boundedJson(value:unknown,maxBytes=16*1024*1024,allowUndefined=false):void {
 let nodes=0,bytes=0;const seen=new Set<object>();
 const visit=(item:unknown,depth:number):void=>{
  if(++nodes>150000||depth>40)throw new AppError('invalid_input','JSON input is too complex',422);
  if(item===undefined&&allowUndefined)return;
  if(item===null||typeof item==='boolean')return;
  if(typeof item==='string'){bytes+=Buffer.byteLength(item);if(bytes>maxBytes)throw new AppError('invalid_input','JSON input is too large',413);return;}
  if(typeof item==='number'&&Number.isFinite(item))return;
  if(typeof item!=='object')throw new AppError('invalid_input','Only finite JSON values are accepted',422);
  if(seen.has(item))throw new AppError('invalid_input','Cyclic input is not accepted',422);
  seen.add(item);
  if(!Array.isArray(item)&&Object.getPrototypeOf(item)!==Object.prototype&&Object.getPrototypeOf(item)!==null)throw new AppError('invalid_input','Only plain JSON objects are accepted',422);
  for(const key of Reflect.ownKeys(item)){
   if(typeof key!=='string'||['__proto__','prototype','constructor'].includes(key))throw new AppError('invalid_input','Unsafe JSON property',422);
   if(Array.isArray(item)&&key==='length')continue;
   const descriptor=Object.getOwnPropertyDescriptor(item,key)!;
   if(!('value' in descriptor))throw new AppError('invalid_input','Accessor properties are not accepted',422);
   bytes+=Buffer.byteLength(key);visit(descriptor.value,depth+1);
  }
  seen.delete(item);
 };
 visit(value,0);
 if(bytes>maxBytes)throw new AppError('invalid_input','JSON input is too large',413);
}
const text=z.string().max(8*1024*1024),id=z.string().min(1).max(1024),num=z.number().finite().nonnegative();
const Text=z.object({type:z.literal('text'),text,textSignature:text.optional()}).strict();
const Image=z.object({type:z.literal('image'),data:text,mimeType:z.enum(['image/png','image/jpeg','image/gif','image/webp'])}).strict();
const Thinking=z.object({type:z.literal('thinking'),thinking:text,thinkingSignature:text.optional(),redacted:z.boolean().optional()}).strict();
const ToolCall=z.object({type:z.literal('toolCall'),id,name:id,arguments:z.record(z.string(),z.unknown()),thoughtSignature:text.optional(),async:z.literal(true).optional(),executionMode:z.enum(['sequential','parallel']).optional()}).strict();
const Usage=z.object({input:num,output:num,cacheRead:num,cacheWrite:num,totalTokens:num,cacheWrite1h:num.optional(),reasoningTokens:num.optional(),cacheTelemetry:z.object({state:z.enum(['available','unavailable'])}).strict().optional(),contextUsage:z.union([z.object({state:z.literal('available'),promptTokens:num,totalTokens:num}).strict(),z.object({state:z.literal('unavailable')}).strict()]).optional(),cost:z.object({input:num,output:num,cacheRead:num,cacheWrite:num,total:num,totalOrigin:z.literal('provider-billed').optional()}).strict()}).strict();
const Replay=z.object({v:z.literal(1),type:id,id:id.optional(),data:text,replayIndex:num.int().optional(),provider:id,api:id,model:id,baseUrlHash:id.optional(),sessionHash:id.optional(),authProfileHash:id.optional(),encryptedContent:text.nullable().optional(),compactedWindow:z.object({state:z.literal('ready'),output:text}).strict().optional()}).strict();
const Message=z.discriminatedUnion('role',[
 z.object({role:z.literal('user'),content:z.union([text,z.array(z.union([Text,Image])).max(10000)]),timestamp:num,runtimeContext:z.object({retained:z.boolean().optional()}).strict().optional(),runtimeContextCarrier:z.boolean().optional(),runtimeContextCarrierRetained:z.boolean().optional(),operatorMessage:z.object({turnScoped:z.boolean()}).strict().optional()}).strict(),
 z.object({role:z.literal('assistant'),content:z.array(z.union([Text,Thinking,ToolCall])).max(10000),api:id,provider:id,model:id,responseModel:id.optional(),responseId:id.optional(),providerReplay:Replay.optional(),turnId:id.optional(),usage:Usage,stopReason:z.enum(['stop','length','toolUse','error','aborted']),endTurn:z.boolean().optional(),errorMessage:text.optional(),errorCode:id.optional(),errorType:id.optional(),errorBody:text.optional(),timestamp:num,diagnostics:z.array(z.record(z.string(),z.unknown())).max(1000).optional(),openclawDelivery:z.record(z.string(),z.unknown()).optional()}).strict(),
 z.object({role:z.literal('toolResult'),toolCallId:id,toolName:id,content:z.array(z.union([Text,Image])).max(10000),details:z.unknown().optional(),isError:z.boolean(),timestamp:num}).strict(),
]);
const ContextInput=z.object({systemPrompt:text.optional(),messages:z.array(Message).max(20000),tools:z.array(z.object({name:id,description:z.string().max(100000),parameters:z.record(z.string(),z.unknown()),async:z.literal(false).optional()}).strict()).max(1000).optional()}).strict();
const Options=z.object({maxTokens:z.number().int().positive().max(2000000).optional(),temperature:z.number().finite().min(0).max(2).optional(),reasoning:z.enum(['minimal','low','medium','high','xhigh','max']).optional(),sessionId:z.string().min(1).max(256).optional(),serviceTier:z.literal('priority').optional(),cacheRetention:z.enum(['short','long']).optional()}).strict();
export function parseModelRequest(request:unknown,maxTokens:number):{context:Context;options:StreamRequestOptions}{
 try{boundedJson(request);}
 catch(error){
  // A conversation grown past the cap (long history, many images): say so plainly and what helps, instead of "JSON input is too large".
  if(error instanceof AppError&&error.status===413)throw new AppError('request_too_large','대화가 모델 요청 한도(16MB)를 넘었습니다. /compact로 대화를 압축하거나 새 세션에서 이어 가세요(이미지가 많은 대화에서 자주 생김).',413);
  throw error;
 }
 const parsed=z.object({context:ContextInput,options:Options}).strict().safeParse(request);
 if(!parsed.success)throw new AppError('invalid_input','Invalid model context or stream options',422);
 if(parsed.data.options.maxTokens!==undefined&&parsed.data.options.maxTokens>maxTokens)throw new AppError('budget_exceeded','Requested output exceeds the selected model or run token limit',422);
 // TypeBox and plain JSON Schema are both accepted by the official SDK.
 return {context:parsed.data.context as Context,options:{...parsed.data.options,maxTokens:parsed.data.options.maxTokens??maxTokens}};
}
