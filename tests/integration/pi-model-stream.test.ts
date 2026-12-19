import {randomUUID} from 'node:crypto';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,describe,expect,it} from 'vitest';
import type {AssistantMessage} from '@openclaw/ai';
import {AgentProfile,type RunContext,type ModelStreamRequest,type AgentEvent} from '@agent-os/contracts';
import {PiDriver} from '../../packages/runner/src/harness/pi.ts';
import {parseModelRequest} from '../../apps/control/src/model-auth-validation.ts';
import {PiSession} from '../../packages/runner/src/harness/pi-state.ts';
import {HostAssistant,createHostPiStream} from '../../packages/runner/src/harness/pi-model-stream.ts';

const roots:string[]=[];
afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});

describe('Pi to strict host model protocol',()=>{
 it.each([
  {mode:'tool',extension:{encryptedContent:'opaque-encrypted-compaction'}},
  {mode:'tool',extension:{encryptedContent:null}},
  {mode:'continuation',extension:{compactedWindow:{state:'ready',output:'[{"type":"compaction","encrypted_content":"opaque-checkpoint"}]'}}},
 ] as const)('preserves native replay extensions across a real Pi Agent $mode exchange and persisted resume',async({mode,extension})=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-pi-stream-')));roots.push(root);
  const spec={id:'fixture-model',name:'Protocol fixture',api:mode==='tool'?'anthropic-messages':'openai-responses',provider:mode==='tool'?'anthropic':'openai',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const profile=AgentProfile.parse({harness:'pi',authMode:'connection',modelConnectionId:randomUUID(),modelSpec:spec,provider:spec.provider,model:spec.id,systemPrompt:'Exercise the protocol fixture tool then finish.',imageDigest:'sha256:'+'a'.repeat(64)});
  let requests=0,executions=0;
  const replay={v:1 as const,type:mode==='tool'?'anthropic-compaction':'openai-responses-retained-compaction',provider:spec.provider,api:spec.api,model:spec.id,baseUrlHash:'fixture-base-url-hash',data:mode==='tool'?'Compacted conversation summary.':'opaque-checkpoint',...(mode==='tool'?{replayIndex:1}:{}),...extension};
  const first:AssistantMessage={role:'assistant',api:spec.api,provider:spec.provider,model:spec.id,responseId:'response-first',turnId:'turn-first',providerReplay:replay,content:mode==='tool'?[{type:'thinking',thinking:'Private reasoning before the replay boundary.',thinkingSignature:'signed-private-reasoning'},{type:'toolCall',id:'tool-first',name:'fixture_tool',arguments:{value:'tool-input'},thoughtSignature:'opaque-tool-signature'}]:[{type:'text',text:'Continuing.',textSignature:'opaque-text-signature'}],stopReason:mode==='tool'?'toolUse':'stop',endTurn:false,usage:{input:3,output:2,cacheRead:0,cacheWrite:0,totalTokens:5,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},timestamp:Date.now()};
  const context:RunContext={cwd:root,stateDir:join(root,'state'),profile,tools:[{id:'fixture_tool',description:'Echo a fixture value',inputSchema:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},location:'sandbox',requiredPermissions:[]}],credentialRef:'OPENAI_API_KEY',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,
   invokeTool:async(name,args)=>{expect(name).toBe('fixture_tool');expect(args).toEqual({value:'tool-input'});executions++;return {content:[{type:'text',text:'tool-result'}],proof:'tool-result'};},
   streamModel:async function*(request:ModelStreamRequest){
    // The authenticated RPC is JSON: emulate only that serialization, then use the production strict parser.
    const parsed=parseModelRequest(JSON.parse(JSON.stringify(request)),100);requests++;
    expect(parsed.context.tools).toMatchObject([{name:'fixture_tool',description:'Echo a fixture value',parameters:{type:'object',properties:{value:{type:'string'}},required:['value'],additionalProperties:false},async:false}]);
    if(requests===2){
     const previous=parsed.context.messages.find(message=>message.role==='assistant');
     expect(previous).toMatchObject({responseId:'response-first',turnId:'turn-first',providerReplay:replay,endTurn:false});
     expect(previous).not.toHaveProperty('thinkingLevel');expect(previous).not.toHaveProperty('durationMs');
     expect(previous?.content.find(block=>block.type===(mode==='tool'?'toolCall':'text'))).toMatchObject(mode==='tool'?{type:'toolCall',id:'tool-first',thoughtSignature:'opaque-tool-signature'}:{type:'text',textSignature:'opaque-text-signature'});
     const results=parsed.context.messages.filter(message=>message.role==='toolResult');
     expect(results).toHaveLength(mode==='tool'?1:0);
     if(mode==='tool')expect(results[0]).toMatchObject({toolCallId:'tool-first',toolName:'fixture_tool',content:[{type:'text',text:'tool-result'}],isError:false});
    }
    expect(requests).toBeLessThanOrEqual(2);
    const message:AssistantMessage=requests===1?first:{...first,providerReplay:undefined,responseId:'response-final',turnId:'turn-final',content:[{type:'text',text:'Finished.'}],stopReason:'stop',endTurn:true};
    yield {type:'start',partial:{...message,content:[]}};
    if(requests===2){
     // Exact native Ollama order: block-start snapshots omit the empty block, text deltas omit partial.
     const thinking:AssistantMessage={...message,content:[{type:'thinking',thinking:'Private fixture reasoning, never persisted.'}]};
     yield {type:'thinking_start',contentIndex:0,partial:{...message,content:[]}};
     yield {type:'thinking_delta',contentIndex:0,delta:'Private fixture reasoning, never persisted.',partial:thinking};
     yield {type:'thinking_end',contentIndex:0,content:'Private fixture reasoning, never persisted.',partial:thinking};
     yield {type:'text_start',contentIndex:1,partial:thinking};
     yield {type:'text_delta',contentIndex:1,delta:'Finish'};
     yield {type:'text_delta',contentIndex:1,delta:'ed.'};
     yield {type:'text_end',contentIndex:1,content:'Finished.',partial:{...message,content:[...thinking.content,...message.content]}};
    }
    yield {type:'done',reason:message.stopReason,message};
   },
  };
  const events:AgentEvent[]=[];
  const input={runId:randomUUID(),sessionId:randomUUID(),profileVersion:1,prompt:'Run the protocol fixture.',limits:{maxTurns:2,maxTokens:1000,timeoutMs:10000}};
  for await(const event of new PiDriver().run(input,context))events.push(event);
  expect(requests).toBe(2);expect(executions).toBe(mode==='tool'?1:0);
  expect(events.filter(event=>event.type==='usage').map(event=>event.payload.cumulativeTokens)).toEqual([5,10]);
  expect(events.some(event=>event.type==='message.final'&&event.payload.text==='Finished.')).toBe(true);
  const saved=events.filter(event=>event.type==='native.session').at(-1);expect(saved).toBeDefined();
  const resumed=await PiSession.load({...input,nativeSessionId:input.sessionId,checkpoint:saved!.payload.checkpoint},context);
  const resumedFirst=resumed.messages.find(message=>message.role==='assistant');
  expect(resumedFirst).toMatchObject({providerReplay:{...replay,...(mode==='tool'?{replayIndex:0}:{})},responseId:'response-first',turnId:'turn-first'});
  if(mode==='tool'){const persisted=HostAssistant.parse(resumedFirst);expect(persisted.content.slice(persisted.providerReplay?.replayIndex??0)).toMatchObject([{type:'toolCall',id:'tool-first',thoughtSignature:'opaque-tool-signature'}]);}
  expect(events.filter(event=>event.type==='message.delta').map(event=>event.payload.text).join('')).toBe('Finished.');
  expect(resumed.messages.filter(message=>message.role==='assistant').flatMap(message=>message.content).some(block=>block.type==='thinking')).toBe(false);
 });
 it.each([
  {type:'anthropic-compaction',replayIndex:0},
  {type:'anthropic-compaction-suppression',replayIndex:1},
  {type:'unsupported-checkpoint',replayIndex:1},
 ])('refuses signed reasoning resume without a covering checkpoint ($type at $replayIndex)',async replay=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'agent-os-pi-reasoning-')));roots.push(root);
  const profile=AgentProfile.parse({harness:'pi',authMode:'connection',modelConnectionId:randomUUID(),provider:'anthropic',model:'fixture-model',systemPrompt:'Signed reasoning privacy fixture',imageDigest:'sha256:'+'a'.repeat(64)});
  const input={runId:randomUUID(),sessionId:randomUUID(),profileVersion:1,prompt:'Fixture',limits:{maxTurns:2,maxTokens:1000,timeoutMs:10000}};
  const context:RunContext={cwd:root,stateDir:join(root,'state'),profile,tools:[],credentialRef:'ANTHROPIC_API_KEY',credentialEnv:{},mcpUrl:'http://127.0.0.1:8081/mcp',mcpToken:randomUUID(),signal:new AbortController().signal,invokeTool:async()=>{throw new Error('No tools in privacy fixture');}};
  const local=await PiSession.load(input,context);
  const assistant=HostAssistant.parse({role:'assistant',api:'anthropic-messages',provider:'anthropic',model:'fixture-model',content:[{type:'thinking',thinking:'Private original signed reasoning.',thinkingSignature:'private-signature'},{type:'text',text:'Public answer.'}],stopReason:'stop',timestamp:Date.now(),usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},providerReplay:{v:1,provider:'anthropic',api:'anthropic-messages',model:'fixture-model',baseUrlHash:'fixture-endpoint',data:'opaque-checkpoint',...replay}});
  const saved=await local.save([assistant]);
  const persisted=await readFile(saved.nativeStatePath,'utf8');expect(persisted).not.toContain('Private original signed reasoning.');expect(persisted).not.toContain('private-signature');
  await expect(PiSession.load({...input,nativeSessionId:input.sessionId,checkpoint:saved.checkpoint},context)).rejects.toMatchObject({code:'resume_state_missing'});
 });
});

describe('the provider\'s message of a refused request',()=>{
 it('is handed to the run and taken off the assistant error, so the transcript and later requests never carry it',async()=>{
  const model={id:'fixture-model',name:'Fixture',api:'anthropic-messages',provider:'anthropic',baseUrl:'http://127.0.0.1:1',reasoning:false,input:['text'],contextWindow:4096,maxTokens:100,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}} as never;
  const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  const error={role:'assistant',content:[],api:'anthropic-messages',provider:'anthropic',model:'fixture-model',usage,stopReason:'error',errorMessage:'invalid_request_error (400): invalid request',errorCode:'invalid_request',timestamp:1};
  const said:string[]=[];
  const stream=createHostPiStream(model,{messages:[{role:'user',content:'hi',timestamp:1}]} as never,{} as never,{signal:new AbortController().signal,onProviderMessage:text=>said.push(text),
   streamModel:async function*(){yield {type:'error',reason:'error',error:{...error,providerMessage:'messages.0.content.0: fixture refusal'}};} as never},()=>undefined);
  const seen:unknown[]=[];for await(const event of stream)seen.push(event);
  expect(said).toEqual(['messages.0.content.0: fixture refusal']);
  const final=await stream.result();
  expect(final).toMatchObject({stopReason:'error',errorMessage:'invalid_request_error (400): invalid request'});
  expect(final).not.toHaveProperty('providerMessage');
  expect(JSON.stringify(seen)).not.toContain('fixture refusal');
 });
});
