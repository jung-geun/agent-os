import {z} from 'zod';
import {createAssistantMessageEventStream,getCurrentSystemPrompt,getCurrentTools,type AssistantMessage,type AssistantMessageEvent,type TranscriptContext,type SimpleStreamOptions,type Model} from '@earendil-works/pi-ai';
import {AppError,type RunContext} from '@agent-os/contracts';
import {RateLimitFacts} from '@agent-os/contracts/rate-limit';

const count=z.number().finite().nonnegative();
const text=z.object({type:z.literal('text'),text:z.string(),textSignature:z.string().optional()});
const thinking=z.object({type:z.literal('thinking'),thinking:z.string(),thinkingSignature:z.string().optional(),redacted:z.boolean().optional()});
const image=z.object({type:z.literal('image'),data:z.string(),mimeType:z.enum(['image/png','image/jpeg','image/gif','image/webp'])});
const inputContent=z.array(z.discriminatedUnion('type',[text,image]));
const tool=z.object({type:z.literal('toolCall'),id:z.string(),name:z.string(),arguments:z.record(z.string(),z.json()),thoughtSignature:z.string().optional(),async:z.literal(true).optional(),executionMode:z.enum(['sequential','parallel']).optional()});
const replay=z.object({v:z.literal(1),type:z.string(),id:z.string().optional(),data:z.string(),encryptedContent:z.string().max(8*1024*1024).nullable().optional(),compactedWindow:z.object({state:z.literal('ready'),output:z.string().max(8*1024*1024)}).strict().optional(),replayIndex:z.number().int().nonnegative().optional(),provider:z.string(),api:z.string(),model:z.string(),baseUrlHash:z.string().optional(),sessionHash:z.string().optional(),authProfileHash:z.string().optional()});
export const HostAssistant=z.object({role:z.literal('assistant'),content:z.array(z.discriminatedUnion('type',[text,thinking,tool])),api:z.string(),provider:z.string(),model:z.string(),responseModel:z.string().optional(),responseId:z.string().optional(),providerReplay:replay.optional(),turnId:z.string().optional(),usage:z.object({input:count,output:count,cacheRead:count,cacheWrite:count,cacheWrite1h:count.optional(),reasoningTokens:count.optional().catch(undefined),totalTokens:count,cost:z.object({input:count,output:count,cacheRead:count,cacheWrite:count,total:count})}),stopReason:z.enum(['stop','length','toolUse','error','aborted']),endTurn:z.boolean().optional(),errorMessage:z.string().optional(),errorCode:z.string().optional(),timestamp:z.number().finite()});
/**
 * The text of a stream whose answer names another model than the one selected: the fixed English words (kept for logs and tests),
 * both identities (model ids and api names, never content), and what the owner does about it.
 */
export function identityMismatchText(selected:{id:string;provider:string;api:string},supplied:{model:string;provider:string;api:string}):string{
 const clip=(value:string)=>value.replace(/[^\w.:/@+-]/g,'').slice(0,80);
 const differs=[selected.id!==supplied.model?'모델 '+clip(selected.id)+' → '+clip(supplied.model):'',selected.provider!==supplied.provider?'공급자 '+clip(selected.provider)+' → '+clip(supplied.provider):'',selected.api!==supplied.api?'API '+clip(selected.api)+' → '+clip(supplied.api):''].filter(Boolean).join(', ');
 return 'Host stream differs from the selected model specification ('+differs+') — 선택한 모델과 공급자가 실제로 답한 모델이 다릅니다. AI 프로바이더(/model-connections)에서 그 연결의 "모델 목록 갱신"을 누르고, 채팅에서 모델을 다시 고른 뒤 새 대화로 시작하세요.';
}
const HostMessage=z.discriminatedUnion('role',[
 z.object({role:z.literal('user'),content:z.union([z.string(),inputContent]),timestamp:count}),
 HostAssistant,
 z.object({role:z.literal('toolResult'),toolCallId:z.string(),toolName:z.string(),content:inputContent,details:z.json().optional(),isError:z.boolean(),timestamp:count}),
]);
const indexed={contentIndex:z.number().int().nonnegative(),partial:HostAssistant};
const hostEvent=z.discriminatedUnion('type',[
 z.object({type:z.literal('start'),partial:HostAssistant}),
 z.object({type:z.literal('text_start'),...indexed}),z.object({type:z.literal('text_delta'),contentIndex:indexed.contentIndex,delta:z.string(),partial:HostAssistant.optional()}),z.object({type:z.literal('text_end'),...indexed,content:z.string()}),
 z.object({type:z.literal('thinking_start'),...indexed}),z.object({type:z.literal('thinking_delta'),...indexed,delta:z.string()}),z.object({type:z.literal('thinking_end'),...indexed,content:z.string()}),
 z.object({type:z.literal('toolcall_start'),...indexed}),z.object({type:z.literal('toolcall_delta'),...indexed,delta:z.string()}),z.object({type:z.literal('toolcall_end'),...indexed,toolCall:tool}),
 z.object({type:z.literal('done'),reason:z.enum(['stop','length','toolUse']),message:HostAssistant}),z.object({type:z.literal('error'),reason:z.enum(['error','aborted']),error:HostAssistant}),
]);

/**
 * Keep the SDK's concrete stream identity while pull iteration drives the bounded RPC.
 * `onProviderMessage` receives the provider's own words for a refused request (the worker's `providerMessage`, already cleaned and
 * cut short): data for the run's failure text and its records. It is taken off the assistant error before anything else sees it, so
 * it never enters the transcript or a later model request. `onRateLimit` receives the facts of a 429 or 529 the same way.
 */
export function createHostPiStream(model:Model<string>,transcript:TranscriptContext,options:SimpleStreamOptions&{serviceTier?:'priority'},context:Pick<RunContext,'streamModel'|'signal'>&{onProviderMessage?:(text:string)=>void;onRateLimit?:(facts:RateLimitFacts)=>void},onFailure:(error:Error)=>void){
 const stream=createAssistantMessageEventStream(),final=Promise.withResolvers<AssistantMessage>();
 void final.promise.catch(()=>{});
 stream.result=()=>final.promise;
 stream[Symbol.asyncIterator]=async function*():AsyncGenerator<AssistantMessageEvent>{
  let latest:AssistantMessage|undefined,started=false,terminal:Extract<AssistantMessageEvent,{type:'done'|'error'}>|undefined;
  try{
   const messages=transcript.messages.filter(message=>message.role!=='system').map(message=>HostMessage.parse(message));
   // OpenClaw has no system-message deltas. Replay Pi's authored deltas into its current context.
   const request={context:{systemPrompt:getCurrentSystemPrompt(transcript.messages),messages,tools:getCurrentTools(transcript.messages).map(item=>({name:item.name,description:item.description,parameters:item.parameters,async:false}))},options:{maxTokens:options.maxTokens,temperature:options.temperature,reasoning:options.reasoning,sessionId:options.sessionId,...options.serviceTier?{serviceTier:options.serviceTier}:{},...options.cacheRetention==='short'||options.cacheRetention==='long'?{cacheRetention:options.cacheRetention}:{}}};
   if(!context.streamModel)throw new AppError('provider_not_configured','Host model stream is unavailable',503);
   for await(const raw of context.streamModel(request,options.signal)){
    if(terminal)throw new AppError('operation_uncertain','Provider emitted events after its terminal result',503);
    const said=(raw as {type?:unknown;error?:{providerMessage?:unknown}}|null)?.type==='error'?(raw as {error?:{providerMessage?:unknown}}).error?.providerMessage:undefined;
    if(typeof said==='string'&&said.trim())context.onProviderMessage?.(said.slice(0,1000));
    if(context.onRateLimit&&(raw as {type?:unknown}|null)?.type==='error'){const facts=RateLimitFacts.safeParse((raw as {error?:{rateLimit?:unknown}}).error?.rateLimit);if(facts.success)context.onRateLimit(facts.data);}
    const event=hostEvent.parse(raw);
    if(event.type==='start'){if(started)throw new AppError('operation_uncertain','Provider restarted an active model stream',503);started=true;}else if(!started&&event.type!=='error')throw new AppError('operation_uncertain','Provider emitted an update before stream start',503);
    const supplied='partial'in event?event.partial:event.type==='done'?event.message:event.type==='error'?event.error:undefined;
    if(supplied){if(supplied.model!==model.id||supplied.provider!==model.provider||supplied.api!==model.api)throw new AppError('runtime_identity_mismatch',identityMismatchText(model,supplied),409);latest=supplied;}
    if(event.type==='done'||event.type==='error'){
     if(event.reason!==(event.type==='done'?event.message.stopReason:event.error.stopReason))throw new AppError('operation_uncertain','Provider terminal reason differs from its assistant message',503);
     if(event.type==='error'&&['PROVIDER_POST_DISPATCH_AMBIGUITY','PROVIDER_FAILURE_WITH_OUTPUT'].includes(event.error.errorCode??''))throw new AppError('operation_uncertain','Provider outcome is ambiguous; model request will not be replayed',503);
     terminal=event;continue;
    }
    if(!latest)throw new AppError('operation_uncertain','Provider update preceded the initial assistant message',503);
    if(event.type==='text_start'||event.type==='thinking_start'){
     const expected=event.type==='text_start'?'text':'thinking',block=latest.content[event.contentIndex];
     // Native Ollama emits *_start before adding its first nonempty block to the snapshot.
     if(!block&&event.contentIndex===latest.content.length)latest.content.push(expected==='text'?{type:'text',text:''}:{type:'thinking',thinking:''});
     else if(!block||block.type!==expected)throw new AppError('operation_uncertain','Provider block start has an inconsistent content index',503);
    }
    if(event.type==='text_delta'&&!event.partial){const block=latest.content[event.contentIndex];if(!block||block.type!=='text')throw new AppError('operation_uncertain','Provider text delta has no matching content block',503);block.text+=event.delta;yield {...event,partial:latest};}
    else if(event.type==='text_delta')yield {...event,partial:latest};
    else yield event;
   }
   if(!terminal)throw new AppError('operation_uncertain','Provider ended without a terminal model result',503);
   final.resolve(terminal.type==='done'?terminal.message:terminal.error);yield terminal;
  }catch(error){const failure=context.signal.aborted&&context.signal.reason instanceof Error?context.signal.reason:error instanceof AppError?error:new AppError('operation_uncertain','Host model protocol failed; request will not be replayed',503);onFailure(failure);final.reject(failure);throw failure;}
 };
 return stream;
}
