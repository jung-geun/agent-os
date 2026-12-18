import { Agent, type AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from 'typebox';
import { createModels, createProvider, type ImageContent, type JsonValue, type Model, type ProviderAuth, type TextContent } from '@earendil-works/pi-ai';
import { anthropicProvider } from '@earendil-works/pi-ai/providers/anthropic';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { AppError, assertPiExecution, RunInput as RunInputSchema, type AgentEvent, type HarnessDriver, type RunContext, type RunInput } from '@agent-os/contracts';
import { PiSession } from './pi-state.js';
import {createHostPiStream} from './pi-model-stream.ts';

/** Awaiting delivery keeps SDK subscribers bounded when the control connection is slow. */
class EventDelivery {
 private pending?:{event:AgentEvent;resolve:()=>void};
 private wake?:()=>void;
 private closed=false;
 async send(event:AgentEvent):Promise<void>{
  if(this.closed)return;
  const {promise,resolve}=Promise.withResolvers<void>();
  this.pending={event,resolve};this.wake?.();await promise;
 }
 async *events():AsyncGenerator<AgentEvent>{
  while(!this.closed||this.pending){
   if(!this.pending){const {promise,resolve}=Promise.withResolvers<void>();this.wake=resolve;await promise;this.wake=undefined;continue;}
   const next=this.pending;this.pending=undefined;next.resolve();yield next.event;
  }
 }
 close():void{this.closed=true;this.pending?.resolve();this.wake?.();}
}

export class PiDriver implements HarnessDriver {
 private readonly active=new Map<string,{agent:Agent;cancel:()=>void}>();

 async cancel(runId:string):Promise<void>{
  const run=this.active.get(runId);
  if(!run)return;
  run.cancel();
  await run.agent.waitForIdle();
 }

 async *run(input:RunInput,context:RunContext):AsyncGenerator<AgentEvent>{
  RunInputSchema.parse(input);
  assertPiExecution(context.profile);
  context.signal.throwIfAborted();
  if(this.active.size)throw new AppError('capacity_exceeded','Pi driver already owns an active run',409);
  if(!context.profile.model)throw new AppError('model_unavailable','Select a model before running this agent',422);
  const hostConnection=context.profile.authMode==='connection';
  if(hostConnection&&(!context.profile.modelConnectionId||!context.profile.modelSpec||!context.streamModel))throw new AppError('provider_not_configured','Pi host connection and model specification are required',503);
  const session=await PiSession.load(input,context);
  if(this.active.size)throw new AppError('capacity_exceeded','Pi driver already owns an active run',409);
  const models=createModels({authContext:{env:async()=>undefined,fileExists:async()=>false},identity:{attribution:null}});
  models.setProvider(anthropicProvider());
  models.setProvider(openaiProvider());
  const endpoint=context.profile.modelEndpoint;
  if(endpoint&&!hostConnection){
   if(endpoint.provider!==context.profile.provider||endpoint.model.id!==context.profile.model)throw new AppError('model_unavailable','Qualified endpoint does not contain the selected provider/model',422);
   const url=new URL(endpoint.baseUrl);
   if(url.protocol!=='https:'||url.username||url.password||url.hash)throw new AppError('model_unavailable','Custom model endpoint must be an owner-qualified HTTPS URL',422);
   const model:Model<'openai-completions'>={id:endpoint.model.id,name:endpoint.model.name??endpoint.model.id,api:'openai-completions',provider:endpoint.provider,baseUrl:endpoint.baseUrl,input:['text'],reasoning:endpoint.model.reasoning,contextWindow:endpoint.model.contextWindow,maxTokens:endpoint.model.maxTokens,cost:{input:0,output:0,cacheRead:0,cacheWrite:0},
    // pi-ai 1.5.1 stopped sending `tools: []` once the history has tool calls; keep the 1.4.0 request shape for these owner endpoints.
    compat:{requiresToolsWithToolHistory:true}};
   const auth:ProviderAuth={apiKey:{name:'OpenShell-mediated endpoint',resolve:async({credential})=>credential?.key?{auth:{apiKey:credential.key},source:'OpenShell placeholder'}:undefined}};
   models.setProvider(createProvider({id:endpoint.provider,baseUrl:endpoint.baseUrl,auth,models:[model],api:openAICompletionsApi()}));
  }
  const spec=context.profile.modelSpec;
  const model:Model<string>|undefined=hostConnection&&spec?{...spec,baseUrl:'https://host-model.invalid'}:models.getModel(context.profile.provider,context.profile.model);
  if(!model||model.id!==context.profile.model||model.provider!==context.profile.provider)throw new AppError('model_unavailable','Selected Pi model is absent from its explicitly registered catalog or host specification',422);
  const reference=context.credentialRef.replace(/^env:/,'');
  if(!hostConnection&&(!/^[A-Z][A-Z0-9_]*$/.test(reference)||!Object.hasOwn(context.credentialEnv,reference)||!context.credentialEnv[reference]))throw new AppError('provider_not_configured','OpenShell-mediated model credential is not configured',503);
  const credential=hostConnection?undefined:context.credentialEnv[reference]!;
  const delivery=new EventDelivery();
  let turns=0,tokens=0,cancelled=false;
  let failure:Error|undefined;
  let agent:Agent;
  const fail=(error:Error):void=>{failure??=error;agent.abort();};
  const budget=():void=>{
   if(tokens>=input.limits.maxTokens){const error=new AppError('budget_exceeded','Pi cumulative model token budget is exhausted',422);failure??=error;throw error;}
  };
  const tools:AgentTool[]=context.tools.map(tool=>({
   name:tool.id,label:tool.id,description:tool.description,parameters:Type.Unsafe<Record<string,unknown>>(tool.inputSchema),executionMode:'sequential',replay:'never',
   execute:async(_toolCallId,args,signal)=>{
    signal?.throwIfAborted();context.signal.throwIfAborted();
    if(cancelled)throw new DOMException('Pi run was cancelled','AbortError');
    budget();
    // The same run-scoped dispatcher rechecks grants/epoch for every call; the snapshot is not authority.
    const result=await context.invokeTool(tool.id,args);
    signal?.throwIfAborted();
    const object=result&&typeof result==='object'?result as Record<string,unknown>:undefined;
    if(object&&Array.isArray(object.content)){
     const content=object.content.flatMap<TextContent|ImageContent>(block=>{
      if(!block||typeof block!=='object')return [];
      const item=block as Record<string,unknown>;
      if(item.type==='text'&&typeof item.text==='string')return [{type:'text' as const,text:item.text}];
      if(item.type==='image'&&typeof item.data==='string'&&typeof item.mimeType==='string')return [{type:'image',data:item.data,mimeType:item.mimeType}];
      return [];
     });
     return {content:content.length?content:[{type:'text',text:JSON.stringify(result)??'null'}],details:result,isError:object.isError===true};
    }
    return {content:[{type:'text',text:typeof result==='string'?result:JSON.stringify(result)??'null'}],details:result};
   }
  }));
  agent=new Agent({
   initialState:{systemPrompt:context.profile.systemPrompt,model,tools,messages:session.messages,thinkingLevel:'off'},sessionId:input.sessionId,toolExecution:'sequential',identity:{attribution:null},
   finishTurn:hostConnection?({message},signal)=>{
    if(message.endTurn!==false||!['stop','toolUse'].includes(message.stopReason))return;
    signal?.throwIfAborted();context.signal.throwIfAborted();
    if(failure)throw failure;
    budget();
    // Pi otherwise continues only for tools; the same streamFn budgets gate this context-only turn.
    return {action:'continue'};
   }:undefined,
   streamFn:(selected,transcript,options)=>{
    context.signal.throwIfAborted();
    if(cancelled)throw new DOMException('Pi run was cancelled','AbortError');
    budget();
    if(turns>=input.limits.maxTurns){const error=new AppError('budget_exceeded','Pi model turn budget is exhausted',422);failure??=error;throw error;}
    turns++;
    const streamOptions={...options,maxTokens:Math.min(selected.maxTokens,input.limits.maxTokens-tokens),timeoutMs:input.limits.timeoutMs};
    return hostConnection?createHostPiStream(selected,transcript,streamOptions,context,error=>{failure??=error;}):models.streamSimple(selected,transcript,{...streamOptions,apiKey:credential});
   }
  });
  const unsubscribe=agent.subscribe(async event=>{
   try{
    if(event.type==='message_update'){
     const update=event.assistantMessageEvent;
     if(update.type==='text_delta')await delivery.send({type:'message.delta',payload:{role:'assistant',text:update.delta}});
    }else if(event.type==='message_end'){
     const message=event.message;
     // Persist only confirmed state. Thinking blocks never enter events or the private transcript.
     await delivery.send({type:'native.session',payload:await session.save(agent.state.messages)});
     if(message.role==='assistant'){
      const usage=message.usage;
      const components=[usage.input,usage.output,usage.cacheRead,usage.cacheWrite];
      if(components.some(value=>!Number.isFinite(value)||value<0)||!Number.isFinite(usage.totalTokens)||usage.totalTokens<0)throw new AppError('budget_exceeded','Pi provider returned invalid token accounting',422);
      const used=Math.max(usage.totalTokens,components.reduce((sum,value)=>sum+value,0));
      tokens+=used;
      await delivery.send({type:'usage',payload:{inputTokens:usage.input,outputTokens:usage.output,cacheReadTokens:usage.cacheRead,cacheWriteTokens:usage.cacheWrite,totalTokens:used,cumulativeTokens:tokens,turns}});
      const text=message.content.filter(block=>block.type==='text').map(block=>block.text).join('');
      if(text)await delivery.send({type:'message.final',payload:{role:'assistant',text}});
      if(message.stopReason==='error')failure??=new AppError('service_unavailable','Pi model request failed',503,true);
      if(message.stopReason==='aborted'&&!cancelled&&!context.signal.aborted&&!failure)failure=new AppError('service_unavailable','Pi model request aborted unexpectedly',503,true);
      if(message.stopReason==='deferred')failure??=new AppError('service_unavailable','Pi model request did not complete synchronously',503);
      if(tokens>input.limits.maxTokens)fail(new AppError('budget_exceeded','Pi cumulative model token budget exceeded',422));
      if(message.stopReason==='length')fail(new AppError('budget_exceeded','Pi model output token limit reached',422));
     }
    }else if(event.type==='tool_execution_start'){
     await delivery.send({type:'tool.start',payload:{toolCallId:event.toolCallId,name:event.toolName,input:event.args as JsonValue}});
    }else if(event.type==='tool_execution_end'){
     await delivery.send({type:'tool.result',payload:{toolCallId:event.toolCallId,name:event.toolName,result:event.result,isError:event.isError,durationMs:event.durationMs}});
    }
   }catch(error){fail(error instanceof Error?error:new Error('Pi event persistence failed'));}
  });
  const cancel=():void=>{cancelled=true;agent.abort();};
  this.active.set(input.runId,{agent,cancel});
  context.signal.addEventListener('abort',cancel,{once:true});
  const timer=setTimeout(()=>fail(new AppError('budget_exceeded','Pi run timeout exceeded',422)),input.limits.timeoutMs);
  timer.unref();
  if(context.signal.aborted)cancel();
  const completion=(async()=>{
   try{
    if(cancelled)throw new DOMException('Pi run was cancelled','AbortError');
    await agent.prompt(input.prompt);
    await agent.waitForIdle();
    if(cancelled)failure??=new DOMException('Pi run was cancelled','AbortError');
   }catch(error){failure??=error instanceof Error?error:new Error('Pi run failed');}
   finally{delivery.close();}
  })();
  try{
   yield* delivery.events();
   await completion;
   if(failure)throw failure;
  }finally{
   delivery.close();cancel();
   await completion;
   await agent.waitForIdle();
   clearTimeout(timer);context.signal.removeEventListener('abort',cancel);unsubscribe();this.active.delete(input.runId);
  }
 }
}
