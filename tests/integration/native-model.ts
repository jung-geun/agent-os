import type {ModelSpec,ModelStreamEvent,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import type {NativeModels} from '../../apps/control/src/native-agent.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';

export const nativeSpec:z.infer<typeof ModelSpec>={id:'fixture-native',name:'Fixture native model',api:'anthropic-messages',provider:'anthropic',contextWindow:200000,maxTokens:8192,reasoning:false,input:['text','image'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
export const nativeLightSpec={...nativeSpec,id:'claude-haiku-5-5',name:'Fixture Haiku'};
export const connectionId='5d1f6a5e-3b0c-4b8a-9d57-0c3a4d1f6a5e';

export interface Turn {/** Reasoning the model shows before its text (a thinking block). */thinking?:string;/** Reasoning the provider kept hidden: an empty thinking block with only an encrypted signature. */hiddenThinking?:boolean;text?:string;splitText?:{at:number;wait:Promise<void>};tools?:{name:string;args:Record<string,unknown>}[];hold?:Promise<void>;afterText?:Promise<void>;fail?:{message:string;code:string};endTurn?:boolean;length?:true;zeroUsage?:true;/** Input tokens this reply reports, i.e. how full the context was. */input?:number;/** Cached input tokens this reply reports reading. */cacheRead?:number}
const usage={input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};

/** A model whose every reply is chosen by `decide` from the real request the agent sent. It speaks the host stream protocol the Pi driver validates. */
/** `specs` are the models the fixture connection offers; replies carry the identity of the model that was asked. */
/** `title` answers the small model's title requests (a conversation's or a sub-session's), given the model asked; by default every title is '자동 제목'. */
export function scriptedModel(decide:(request:ModelStreamRequest,call:number)=>Turn,specs:z.infer<typeof ModelSpec>[]=[nativeSpec],title:(request:ModelStreamRequest,modelId:string)=>Turn=()=>({text:'자동 제목'})){
 const requests:ModelStreamRequest[]=[],titleRequests:ModelStreamRequest[]=[],titleModels:string[]=[];
 const api:NativeModels={
  connections:async()=>({items:[{id:connectionId,status:'configured',models:specs.map(spec=>({id:spec.id,name:spec.name}))}]}),
  models:async()=>({items:specs}),
  async *streamApproved(_connection:string,modelId:string,request:ModelStreamRequest,authority:{signal:AbortSignal}):AsyncIterable<ModelStreamEvent>{
   // The real central validator: the production path rejects what it cannot accept, so the fake must too.
   parseModelRequest(request,nativeSpec.maxTokens);
   const spec=specs.find(item=>item.id===modelId)??nativeSpec,call=requests.length,titling=systemPromptOf(request).startsWith('You write the title')||systemPromptOf(request).startsWith('You match a chat message')||systemPromptOf(request).startsWith('You route a spoken request');
   // The small model that names a conversation (or judges a chat answer, native-chat-answer.ts, or a spoken request, native-voice-work.ts) is not part of the conversation's requests.
   (titling?titleRequests:requests).push(request);
   if(titling)titleModels.push(modelId);
   const turn:Turn=titling?title(request,modelId):decide(request,call),content:Record<string,unknown>[]=[];
   const message=(stopReason:string)=>structuredClone({role:'assistant',content,api:spec.api,provider:spec.provider,model:spec.id,usage:turn.zeroUsage?{...usage,input:0,output:0,totalTokens:0}:turn.input===undefined&&turn.cacheRead===undefined?usage:{...usage,input:turn.input??usage.input,cacheRead:turn.cacheRead??0,totalTokens:(turn.input??usage.input)+(turn.cacheRead??0)+usage.output},stopReason,timestamp:Date.now(),...turn.endTurn!==undefined?{endTurn:turn.endTurn}:{},...turn.fail&&stopReason==='error'?{errorMessage:turn.fail.message,errorCode:turn.fail.code}:{}});
   yield {type:'start',partial:message('stop')};
   if(turn.hold){
    await new Promise<void>((resolve,reject)=>{const abort=()=>reject(authority.signal.reason??new DOMException('Aborted','AbortError'));if(authority.signal.aborted)return abort();authority.signal.addEventListener('abort',abort,{once:true});void turn.hold!.then(()=>{authority.signal.removeEventListener('abort',abort);resolve();});});
   }
   if(turn.fail){yield {type:'error',reason:'error',error:message('error')};return;}
   if(turn.hiddenThinking&&!turn.thinking){
    content.push({type:'thinking',thinking:'',thinkingSignature:'encrypted-reasoning'});
    yield {type:'thinking_start',contentIndex:0,partial:message('stop')};
    yield {type:'thinking_end',contentIndex:0,content:'',partial:message('stop')};
   }
   if(turn.thinking){
    content.push({type:'thinking',thinking:''});
    yield {type:'thinking_start',contentIndex:0,partial:message('stop')};
    (content[0] as {thinking:string}).thinking=turn.thinking;
    yield {type:'thinking_delta',contentIndex:0,delta:turn.thinking,partial:message('stop')};
    yield {type:'thinking_end',contentIndex:0,content:turn.thinking,partial:message('stop')};
   }
   if(turn.text){
    const at=content.length;
    content.push({type:'text',text:''});
    yield {type:'text_start',contentIndex:at,partial:message('stop')};
    const block=content[at] as {text:string},split=turn.splitText;
    if(split){
     block.text=turn.text.slice(0,split.at);
     yield {type:'text_delta',contentIndex:at,delta:block.text,partial:message('stop')};
     await split.wait;
    }
    block.text=turn.text;
    yield {type:'text_delta',contentIndex:at,delta:turn.text.slice(split?.at??0),partial:message('stop')};
    yield {type:'text_end',contentIndex:at,content:turn.text,partial:message('stop')};
    if(turn.afterText)await turn.afterText;
   }
   for(const [index,tool] of (turn.tools??[]).entries()){
    const toolCall={type:'toolCall',id:'call-'+call+'-'+index,name:tool.name,arguments:tool.args};
    content.push(toolCall);
    yield {type:'toolcall_end',contentIndex:content.length-1,toolCall,partial:message('toolUse')};
   }
   const reason=turn.length?'length':turn.tools?.length?'toolUse':'stop';
   yield {type:'done',reason,message:message(reason)};
  },
 };
 return {api,requests,titleRequests,titleModels};
}
/** A tool result as the tool said it: without the data boundary the agent wraps it in (docs/guest-safety.md §4.1, native-safety.ts). */
export const unwrapped=(text:string)=>{const match=/^⟦tool-result [^⟧]*#([0-9a-f]+)⟧\n([\s\S]*)\n⟦\/tool-result#\1⟧$/.exec(text);return match?match[2]!:text;};
/** Tool results the agent has received so far in this request, newest last (as the tools said them). */
export const toolResults=(request:ModelStreamRequest,currentTurn=false)=>{
 const messages=(request.context as {messages:{role:string;toolName?:string;content:unknown}[]}).messages;
 return (currentTurn?messages.slice(messages.findLastIndex(message=>message.role==='user')+1):messages).filter(message=>message.role==='toolResult').map(message=>({name:String(message.toolName),text:(message.content as {type:string;text?:string}[]).map(block=>unwrapped(block.text??'')).join('')}));
};
export const systemPromptOf=(request:ModelStreamRequest)=>String((request.context as {systemPrompt?:string}).systemPrompt??'');
export const toolNamesOf=(request:ModelStreamRequest)=>((request.context as {tools?:{name:string}[]}).tools??[]).map(tool=>tool.name);
export const userTexts=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages.filter(message=>message.role==='user').map(message=>typeof message.content==='string'?message.content:(message.content as {text?:string}[]).map(block=>block.text??'').join(''));
