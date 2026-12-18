import {randomUUID} from 'node:crypto';
import {createServer,type IncomingHttpHeaders,type Server} from 'node:http';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Agent,type AgentTool} from '@earendil-works/pi-agent-core';
import {createAssistantMessageEventStream,type AssistantMessage,type Model} from '@earendil-works/pi-ai';
import {Type} from 'typebox';
import {AgentProfile,type AgentEvent,type RunContext} from '@agent-os/contracts';
import {PiDriver} from '../../packages/runner/src/harness/pi.ts';

// Behaviour AgentOS gains from pi 1.10 (pi-ai message threads since 1.5.1, agent-core abort results since 1.6.0).
// No real model is called: Anthropic is a local fake server and every other URL is refused.

type Seen={body:Record<string,any>;headers:IncomingHttpHeaders};
const roots:string[]=[],servers:Server[]=[];
afterEach(async()=>{
 vi.unstubAllGlobals();
 for(const server of servers.splice(0))await new Promise(resolve=>server.close(resolve));
 for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});
});

/** A fake Anthropic Messages endpoint: replies are text, or a fixture_tool call when the last user turn asks for one. */
async function fakeAnthropic(model:string){
 const seen:Seen[]=[];
 const server=createServer((request,response)=>{
  let raw='';request.on('data',chunk=>raw+=chunk);
  request.on('end',()=>{
   const body=JSON.parse(raw);seen.push({body,headers:request.headers});
   const id='msg_fixture_'+seen.length;
   const last=body.messages.at(-1);
   const text=typeof last.content==='string'?last.content:last.content.map((block:any)=>block.text??'').join('');
   const tool=text.includes('use the tool');
   const events:[string,unknown][]=[
    ['message_start',{type:'message_start',message:{id,type:'message',role:'assistant',model,content:[],stop_reason:null,usage:{input_tokens:10,output_tokens:1,cache_read_input_tokens:0,cache_creation_input_tokens:0}}}],
    ...(tool?[
     ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'tool_use',id:'toolu_fixture_'+seen.length,name:'fixture_tool',input:{}}}],
     ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"value":"x"}'}}],
    ] as [string,unknown][]:[
     ['content_block_start',{type:'content_block_start',index:0,content_block:{type:'text',text:''}}],
     ['content_block_delta',{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Reply '+seen.length}}],
    ] as [string,unknown][]),
    ['content_block_stop',{type:'content_block_stop',index:0}],
    ['message_delta',{type:'message_delta',delta:{stop_reason:tool?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:4}}],
    ['message_stop',{type:'message_stop'}],
   ];
   response.writeHead(200,{'content-type':'text/event-stream','request-id':'req_'+seen.length});
   response.end(events.map(([event,data])=>`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''));
  });
 });
 servers.push(server);
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=(server.address() as {port:number}).port;
 const realFetch=globalThis.fetch;
 // The catalog model's baseUrl is api.anthropic.com, which is what turns message threads on by default: route it here.
 vi.stubGlobal('fetch',(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  if(url.hostname!=='api.anthropic.com')throw new Error('test refuses network access to '+url.hostname);
  return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`,init);
 });
 return seen;
}

describe('pi 1.10 upgrade behaviour',()=>{
 it('PiDriver sends Anthropic follow-up requests of a session as message-thread continuations with only the new messages',async()=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-pi-threads-')));roots.push(root);
  const model='claude-haiku-4-5';
  const seen=await fakeAnthropic(model);
  const profile=AgentProfile.parse({harness:'pi',provider:'anthropic',model,authMode:'api_key',systemPrompt:'Answer briefly.',imageDigest:'sha256:'+'a'.repeat(64)});
  let executions=0;
  const context:RunContext={cwd:root,stateDir:join(root,'state'),profile,
   tools:[{id:'fixture_tool',description:'Echo a fixture value',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},location:'sandbox',requiredPermissions:[]}],
   credentialRef:'env:FIXTURE_ANTHROPIC_KEY',credentialEnv:{FIXTURE_ANTHROPIC_KEY:'fixture-key-not-real'},mcpUrl:'http://127.0.0.1:9/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,
   invokeTool:async()=>{executions++;return {content:[{type:'text',text:'tool-result'}]};}};
  const sessionId=randomUUID(),limits={maxTurns:4,maxTokens:10000,timeoutMs:10000};
  const run=async(prompt:string,checkpoint?:unknown)=>{
   const events:AgentEvent[]=[];
   for await(const event of new PiDriver().run({runId:randomUUID(),sessionId,profileVersion:1,prompt,limits,...checkpoint?{nativeSessionId:sessionId,checkpoint}:{}},context))events.push(event);
   return events;
  };
  // Run 1: a tool call and the answer after it (two requests in one run).
  const first=await run('Please use the tool.');
  expect(executions).toBe(1);
  expect(seen).toHaveLength(2);
  expect(String(seen[0]!.headers['anthropic-beta'])).toContain('message-threads-2026-08-12');
  expect(seen[0]!.body.thread).toEqual({type:'create'});
  // The prompt cache is still marked (threads change only what is sent, not caching).
  expect(JSON.stringify(seen[0]!.body)).toContain('cache_control');
  expect(seen[0]!.body.system).toBeDefined();expect(seen[0]!.body.tools).toHaveLength(1);
  // Second request of the run continues the first reply: only the tool result goes out, no system prompt or tools again.
  expect(seen[1]!.body.thread).toEqual({type:'continue',previous_message_id:'msg_fixture_1'});
  expect(seen[1]!.body.messages).toHaveLength(1);
  expect(seen[1]!.body.messages[0].role).toBe('user');
  expect(JSON.stringify(seen[1]!.body.messages[0].content)).toContain('tool_result');
  expect(seen[1]!.body.system).toBeUndefined();expect(seen[1]!.body.tools).toBeUndefined();
  // Run 2 of the same session, resumed from the saved transcript in the same process: continues the thread too.
  const saved=first.filter(event=>event.type==='native.session').at(-1)!;
  await run('And now a short answer.',saved.payload.checkpoint);
  expect(seen).toHaveLength(3);
  expect(seen[2]!.body.thread).toEqual({type:'continue',previous_message_id:'msg_fixture_2'});
  expect(seen[2]!.body.messages).toHaveLength(1);
  expect(JSON.stringify(seen[2]!.body.messages[0])).toContain('And now a short answer.');
 });

 it('records an "Operation aborted" result for tool calls an abort skipped mid-batch, so the transcript stays complete',async()=>{
  const model:Model<'anthropic-messages'>={id:'fixture-model',name:'Fixture',api:'anthropic-messages',provider:'fixture',baseUrl:'https://fixture.invalid',reasoning:false,input:['text'],contextWindow:4096,maxTokens:100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  let agent:Agent;
  const calls:string[]=[];
  let streams=0;
  const tool:AgentTool={name:'step',label:'step',description:'One step',parameters:Type.Object({n:Type.Number()}),
   execute:async(_id,params)=>{calls.push(String((params as {n:number}).n));if((params as {n:number}).n===1)agent.abort();return {content:[{type:'text',text:'done '+(params as {n:number}).n}],details:{}};}};
  const message:AssistantMessage={role:'assistant',api:model.api,provider:model.provider,model:model.id,content:[1,2,3].map(n=>({type:'toolCall' as const,id:'call-'+n,name:'step',arguments:{n}})),usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'toolUse',timestamp:Date.now()};
  agent=new Agent({initialState:{systemPrompt:'fixture',model,tools:[tool],messages:[],thinkingLevel:'off'},toolExecution:'sequential',identity:{attribution:null},
   // Like a real provider stream, the request after the abort ends as aborted (createHostPiStream honours the signal the same way).
   streamFn:(_model,_context,options)=>{
    streams++;
    const stream=createAssistantMessageEventStream();
    setTimeout(()=>{
     if(options?.signal?.aborted){const aborted:AssistantMessage={...message,content:[],stopReason:'aborted'};stream.push({type:'error',reason:'aborted',error:aborted});return;}
     stream.push({type:'start',partial:message});stream.push({type:'done',reason:'toolUse',message});
    },1);
    return stream;
   }});
  await agent.prompt('go').catch(()=>{});
  await agent.waitForIdle();
  expect(streams).toBeLessThanOrEqual(2);
  expect(calls).toEqual(['1']);
  const results=agent.state.messages.filter(item=>item.role==='toolResult');
  expect(results.map(item=>item.toolCallId)).toEqual(['call-1','call-2','call-3']);
  for(const skipped of results.slice(1)){expect(skipped.isError).toBe(true);expect(JSON.stringify(skipped.content)).toContain('Operation aborted');}
 });
});
