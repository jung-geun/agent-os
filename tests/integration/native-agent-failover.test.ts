import {ModelReplySummary} from '@agent-os/contracts/native-reply';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {appendEvent} from '@agent-os/db';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {failoverLine,towards} from '@agent-os/contracts/native-failover';
import {NativeAgentService,readStoredConfig,storedConfig,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {carryOver,CircuitBreaker,classifyFailure,fallbackChain,queuedOf} from '../../apps/control/src/native-failover.ts';
import {providerErrorCategory} from '../../packages/providers/src/error-category.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {RunFold,renderLive} from '../../apps/control/src/discord-live.ts';
import {buildRunTree,consoleHistoryReducer} from '../../apps/web/src/task-console-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {settingsScript} from './agentos-settings-script.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';

const A='11111111-1111-4111-8111-111111111111',C='33333333-3333-4333-8333-333333333333',G='44444444-4444-4444-8444-444444444444';
const spec=(id:string,name:string,provider:string,api:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider,api,reasoning:true});
const fable=spec('claude-fable-5-6','Claude Fable 5.6','anthropic','anthropic-messages');
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5','anthropic','anthropic-messages'),spec('claude-sonnet-5-5','Claude Sonnet 5.5','anthropic','anthropic-messages'),spec('claude-opus-5-5','Claude Opus 5.5','anthropic','anthropic-messages')];
const codex=[spec('gpt-6-luna','GPT-6 Luna','openai-codex','openai-responses'),spec('gpt-6-terra','GPT-6 Terra','openai-codex','openai-responses'),spec('gpt-6.2-sol','GPT-6.2 Sol','openai-codex','openai-responses')];
const gemini=[spec('gemini-4-flash','Gemini 4 Flash','google','google-generative-ai'),spec('gemini-4-pro','Gemini 4 Pro','google','google-generative-ai')];
const claudeConnection:RouterConnection={id:A,label:'Claude',providerId:'anthropic',methodId:'oauth',status:'configured',models:claude.map(({id,name})=>({id,name}))};
const codexConnection:RouterConnection={id:C,label:'Codex',providerId:'openai-codex',methodId:'oauth',status:'configured',models:codex.map(({id,name})=>({id,name}))};
const geminiConnection:RouterConnection={id:G,label:'Gemini',providerId:'google',methodId:'oauth',status:'configured',models:gemini.map(({id,name})=>({id,name}))};
const providerError=(code='provider_error'):Turn=>({fail:{message:'Provider returned an error',code}});
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');
const messagesOf=(request:ModelStreamRequest)=>(request.context as {messages:{role:string;content:unknown}[]}).messages;

describe('model failover: the policy',()=>{
 it('classifies failures: transient ones are retried, the rest are not',()=>{
  expect(classifyFailure('service_unavailable','Provider returned an error')).toBe('transient');
  expect(classifyFailure('overloaded','Provider returned an error')).toBe('transient');
  expect(classifyFailure(null,'503 Service Unavailable')).toBe('transient');
  expect(classifyFailure(null,'read ECONNRESET')).toBe('transient');
  expect(classifyFailure('timeout',null)).toBe('transient');
  expect(classifyFailure('rate_limited','Provider returned an error')).toBe('quota');
  expect(classifyFailure('context_overflow','Provider returned an error')).toBe('context');
  // The category the worker attaches wins over the sanitized message.
  expect(classifyFailure('auth_failed','Provider returned an error')).toBe('fatal');
  expect(classifyFailure('content_policy','Provider returned an error')).toBe('fatal');
  expect(classifyFailure('invalid_request','Provider returned an error')).toBe('fatal');
  expect(classifyFailure('budget_exceeded','이 실행의 시간 한도를 넘었습니다.')).toBe('budget');
  expect(classifyFailure('x','tool loop broke')).toBe('unknown');
  expect(classifyFailure('internal','모델 공급자 오류: Anthropic 오류 — provider returned an error. [provider_error · provider returned an error]')).toBe('unknown');
  expect(classifyFailure(null,'Provider returned an error')).toBe('transient');
  // The host's classified provider codes in the run's error text (provider-errors.ts).
  expect(classifyFailure('service_unavailable','모델 공급자 오류: Anthropic 과부하(529, overloaded_error) — 잠시 후 다시 시도하면 됩니다. [provider_overloaded · overloaded]')).toBe('transient');
  expect(classifyFailure('service_unavailable','모델 공급자 오류: Anthropic 오류 — provider returned an error. [provider_error · provider returned an error]')).toBe('transient');
  expect(classifyFailure('service_unavailable','모델 공급자 오류: 인증 실패 [provider_auth · authentication failed]')).toBe('fatal');
  expect(classifyFailure('service_unavailable','모델 공급자 오류: 잘못된 요청 [provider_invalid_request · prompt is too long (210000 tokens > 200000)]')).toBe('context');
  expect(classifyFailure('provider_rate_limited',null)).toBe('quota');
  // The worker's categories (only the category crosses the worker boundary).
  expect(providerErrorCategory({errorMessage:'529 {"type":"overloaded_error"}'})).toBe('overloaded');
  expect(providerErrorCategory({errorMessage:'401 invalid x-api-key'})).toBe('auth_failed');
  expect(providerErrorCategory({errorMessage:'prompt is too long: 210000 tokens > 200000 maximum'})).toBe('context_overflow');
  expect(providerErrorCategory({errorMessage:'x',diagnostics:[{error:{message:'socket hang up'}}]})).toBe('network_error');
 });

 it('builds the automatic chain: the same provider, then the other providers at the same tier; a sub-agent uses its tier',()=>{
  const list=[claudeConnection,codexConnection,geminiConnection];
  // Opus has no other heavy model at Claude: the tier below, then Codex and Gemini heavy.
  expect(fallbackChain(list,{connectionId:A,model:'claude-opus-5-5'})).toEqual([{connectionId:A,model:'claude-sonnet-5-5'},{connectionId:C,model:'gpt-6.2-sol'},{connectionId:G,model:'gemini-4-pro'}]);
  // A light sub-agent: no lighter Claude model, so the light models of the other providers.
  expect(fallbackChain(list,{connectionId:A,model:'claude-haiku-5-5'},{tier:'light'})).toEqual([{connectionId:C,model:'gpt-6-luna'},{connectionId:G,model:'gemini-4-flash'}]);
  // A list as the owner set it: the main agent uses the named models, a sub-agent its tier at each named provider.
  const setting=[{connectionId:C,model:'gpt-6.2-sol'},{connectionId:G,model:'gemini-4-pro'}];
  expect(fallbackChain(list,{connectionId:A,model:'claude-opus-5-5'},{setting})).toEqual(setting);
  expect(fallbackChain(list,{connectionId:A,model:'claude-haiku-5-5'},{setting,tier:'light'})).toEqual([{connectionId:C,model:'gpt-6-luna'},{connectionId:G,model:'gemini-4-flash'}]);
  expect(fallbackChain(list,{connectionId:A,model:'claude-opus-5-5'},{setting:[]})).toEqual([]);
  // A signed-out provider is left out.
  expect(fallbackChain([claudeConnection,{...codexConnection,status:'disconnected'}],{connectionId:A,model:'claude-opus-5-5'},{setting})).toEqual([]);
 });

 it('does not fall back to frontier automatically or through a saved chain unless allowed',()=>{
  const list=[{...claudeConnection,models:[...claudeConnection.models,fable]},codexConnection];
  const start={connectionId:A,model:'claude-opus-5-5'},target={connectionId:A,model:fable.id};
  expect(fallbackChain(list,start)).not.toContainEqual(target);
  expect(fallbackChain(list,start,{setting:[target]})).toEqual([]);
  expect(fallbackChain(list,start,{setting:[target],policy:{top:['fable']}})).toEqual([target]);
 });

 it('keeps both Ollama providers out of implicit fallback but accepts explicitly named models',()=>{
  const start={connectionId:A,model:'claude-opus-5-5'};
  for(const providerId of ['ollama','ollama-cloud']){
   // Use an otherwise automatically eligible model ID so the provider exclusion is exercised.
   const local={...codexConnection,providerId};
   const list=[claudeConnection,local];
   const requested={connectionId:local.id,model:'gpt-6.2-sol'};
   expect(fallbackChain(list,start)).not.toContainEqual(requested);
   expect(fallbackChain(list,start,{setting:[requested]})).toEqual([requested]);
   expect(fallbackChain(list,start,{setting:[requested],tier:'light'})).toEqual([requested]);
  }
 });
 it('keeps account refusals out of implicit paid fallbacks, but respects an explicit chain',()=>{
  const id='gpt-6.2-astra',start={connectionId:C,model:id},api={connectionId:G,model:'gpt-6-astra'};
  const sub={...codexConnection,methodId:'oauth',models:[{id},{id:'gpt-6.2-sol'}],unavailableModels:[{id,until:new Date(Date.now()+60_000).toISOString()}]};
  const key={...codexConnection,id:G,methodId:'api-key',models:[{id:api.model}]};
  const list=[sub,key];
  expect(fallbackChain(list,start)).toEqual([{connectionId:C,model:'gpt-6.2-sol'}]);
  expect(fallbackChain(list,start,{setting:[api]})).toEqual([]);
  expect(fallbackChain(list,start,{setting:[api],policy:{top:'allow'}})).toEqual([api]);
 });

 it('opens the circuit breaker after N failures within the window and closes it after the pause',()=>{
  let now=0;
  const breaker=new CircuitBreaker({failures:3,windowMs:300_000,openMs:300_000},()=>now);
  breaker.fail('m');now+=200_000;breaker.fail('m');now+=200_000;
  // The first failure fell out of the window.
  breaker.fail('m');expect(breaker.isOpen('m')).toBe(false);
  breaker.fail('m');expect(breaker.isOpen('m')).toBe(true);
  now+=299_000;expect(breaker.isOpen('m')).toBe(true);
  now+=2_000;expect(breaker.isOpen('m')).toBe(false);
 });

 it('carries a transcript over to another model: reasoning dropped, the tool loop in progress written out, the failed reply gone',()=>{
  const messages=[
   {role:'user',content:[{type:'text',text:'목록을 보고 정리해'}],timestamp:1},
   {role:'assistant',content:[{type:'thinking',thinking:'생각',thinkingSignature:'sig'},{type:'text',text:'보겠습니다'},{type:'toolCall',id:'t1',name:'list_dir',arguments:{path:'.'},thoughtSignature:'x'}],api:'anthropic-messages',provider:'anthropic',model:'claude-opus-5-5',stopReason:'toolUse',timestamp:2},
   {role:'toolResult',toolCallId:'t1',toolName:'list_dir',content:[{type:'text',text:'a.txt\nb.txt'}],isError:false,timestamp:3},
   {role:'assistant',content:[],api:'anthropic-messages',provider:'anthropic',model:'claude-opus-5-5',stopReason:'error',errorMessage:'Provider returned an error',timestamp:4},
  ] as unknown as AgentMessage[];
  // The same model and account keeps it as it is (only the failed reply goes).
  const same=carryOver(messages,[],null)!;
  expect(same.messages).toHaveLength(3);expect(same.resume).toBe(true);
  const moved=carryOver(messages,[],{provider:'openai-codex',api:'openai-responses',id:'gpt-6.2-sol'})!;
  const text=JSON.stringify(moved.messages);
  expect(moved.messages.map(message=>message.role)).toEqual(['user','assistant','user']);
  expect(text).not.toContain('thinking');expect(text).not.toContain('Signature');expect(text).not.toContain('toolCall');
  expect(text).toContain('[AgentOS: tool call list_dir {\\"path\\":\\".\\"}]');
  expect(text).toContain('[AgentOS: result of list_dir]\\na.txt\\nb.txt');
  expect(moved.resume).toBe(true);
  // A transcript that ends with a reply continues with a note; queued messages come last.
  const answered=carryOver([messages[0]!,{role:'assistant',content:[{type:'text',text:'끝'}],stopReason:'stop',timestamp:5} as unknown as AgentMessage],[],null)!;
  expect(answered.resume).toBe(false);
  const queued=carryOver(messages.slice(0,1),[{role:'user',content:[{type:'text',text:'하나 더'}],timestamp:6} as unknown as AgentMessage],null)!;
  expect(queued.messages.at(-1)).toMatchObject({role:'user'});expect(queued.messages).toHaveLength(2);
  expect(queuedOf({peekQueuedMessages:()=>[]})).toEqual([]);
 });

 it('writes the notice the web and Discord show',()=>{
  expect(failoverLine('Claude Opus 5.5','GPT-6.2 Sol','transient')).toBe('⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환');
  expect(failoverLine('GPT-6.2 Sol','Gemini 4 Pro','quota')).toBe('⚠️ GPT-6.2 Sol 사용량 한도로 Gemini 4 Pro로 전환');
  expect([towards('Neon'),towards('GPT-6'),towards('Opus 5.3'),towards('소넷')]).toEqual(['Neon으로','GPT-6으로','Opus 5.3으로','소넷으로']);
 });

 it('stores the chain beside the config, where older versions do not read it',()=>{
  const config={enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false,effort:'auto' as const,fast:false,fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]};
  const files=storedConfig(config);
  expect(JSON.parse(files.config)).not.toHaveProperty('fallbacks');
  expect(readStoredConfig(files.config,files.effort)).toEqual(config);
  // Absent: automatic.
  const {fallbacks:_omit,...auto}=config;
  expect(readStoredConfig(storedConfig(auto).config,storedConfig(auto).effort)).not.toHaveProperty('fallbacks');
 });

 it('shows the switch in the web timeline and in the Discord live message',()=>{
  const at=new Date().toISOString(),run='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',session='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const event=(seq:number,type:string,payload:Record<string,unknown>)=>({seq,sessionId:session,runId:run,parentRunId:null,role:'main',type,payload,at}) as unknown as NativeEvent;
  const failover=event(2,'run.failover',{from:{connectionId:A,model:'claude-opus-5-5',name:'Claude Opus 5.5'},to:{connectionId:C,model:'gpt-6.2-sol',name:'GPT-6.2 Sol'},model:'gpt-6.2-sol',kind:'transient',reason:'Provider returned an error',text:'⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환'});
  const fold=new RunFold(run,'main');
  fold.apply(event(1,'run.started',{model:'claude-opus-5-5'}));fold.apply(failover);
  expect(renderLive(fold)).toContain('-# ⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환');
  const history=consoleHistoryReducer({sessionId:session,lastSeq:0,truncated:false,events:[],runs:new Map([[run,{id:run,sessionId:session,parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'claude-opus-5-5',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[]}]])},{type:'event',event:failover as never})!;
  const [view]=buildRunTree(history);
  expect(view!.timeline).toEqual([{kind:'notice',id:'failover-2',text:'⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환',at,detail:'Provider returned an error'}]);
  expect(view!.attempt?.model).toBe('gpt-6.2-sol');
 });
});

describe('model failover: runs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await writeEagerTools(f.store,['agentos_settings']);workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 /** Claude and Codex signed in; every model request records which model served it. No backoff waits in tests. */
 async function make(decide:(request:ModelStreamRequest,served:{connectionId:string;model:string})=>Turn,{fallbacks,accounts=[claudeConnection,codexConnection],thrown,extra=[]}:{fallbacks?:{connectionId:string;model:string}[];accounts?:RouterConnection[];extra?:z.infer<typeof ModelSpec>[];/** An error the connection service throws before the stream (its connection is broken). */thrown?:(served:{connectionId:string;model:string})=>Error|undefined}={}){
  const served:{connectionId:string;model:string}[]=[],requests:{model:string;request:ModelStreamRequest}[]=[];
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>decide(request,current),[...claude,...codex,...gemini,...extra]);
  const api:NativeModels={
   connections:async()=>({items:accounts}),
   models:async connectionId=>({items:connectionId===C?codex:connectionId===G?gemini:[...claude,...extra]}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title')){served.push(current);requests.push({model:modelId,request});}
    const error=thrown?.(current);if(error)throw error;
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false,...fallbacks?{fallbacks}:{}});
  return {service,served,requests};
 }
 const ask=async(service:NativeAgentService,sessionId:string,message:string)=>service.completion((await service.submit(sessionId,{message,idempotencyKey:message})).runId,AbortSignal.timeout(20_000));
 const eventsOf=async(service:NativeAgentService,sessionId:string,type:string)=>(await service.detail(sessionId)).events.filter(event=>event.type===type).map(event=>event.payload);

 it('retries a transient error on the same model, then succeeds there',async()=>{
  let calls=0;
  const {service,served}=await make(()=>++calls===1?providerError():{text:'두 번째에 성공'});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'두 번째에 성공'});
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5']);
  expect(await eventsOf(service,session.id,'run.retry')).toMatchObject([{attempt:2,of:3,change:'retry',kind:'transient',model:'claude-opus-5-5',reason:expect.stringMatching(/provider returned an error/i)}]);
  expect(await eventsOf(service,session.id,'run.failover')).toEqual([]);
 },30000);

 it('moves a run that keeps failing to the next model of the chain, between turns and with its transcript',async()=>{
  const {service,served,requests}=await make((request,current)=>{
   if(current.model==='claude-opus-5-5')return toolResults(request).length?providerError():{tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'Sol이 이어서 끝냄'};
  },{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const session=await service.createSession({});
  // The conversation chose Opus itself: the switch to another provider is still allowed (it is failover, not the owner's change).
  await service.setSessionModel(session.id,{connectionId:A,model:'claude-opus-5-5'});
  const result=await ask(service,session.id,'목록을 보고 정리해');
  expect(result).toMatchObject({state:'succeeded',finalText:'Sol이 이어서 끝냄'});
  // One tool turn, the failed request and its two retries, then Sol.
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5','claude-opus-5-5','claude-opus-5-5','gpt-6.2-sol']);
  const [failover]=await eventsOf(service,session.id,'run.failover');
  expect(failover).toMatchObject({from:{connectionId:A,model:'claude-opus-5-5',name:'Claude Opus 5.5'},to:{connectionId:C,model:'gpt-6.2-sol',name:'GPT-6.2 Sol'},kind:'transient',text:'⚠️ Opus 5.5 오류로 GPT-6.2 Sol로 전환'});
  // The tool ran once; Sol got the request and what was done, written out as text.
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  const sol=requests.at(-1)!.request,texts=userTexts(sol).join('\n');
  expect(texts).toContain('목록을 보고 정리해');
  expect(texts).toContain('[AgentOS: result of list_dir]');
  expect(JSON.stringify(messagesOf(sol))).toContain('[AgentOS: tool call list_dir');
  expect(messagesOf(sol).some(message=>message.role==='toolResult')).toBe(false);
  // The run records the model that served it last; the next run of the conversation starts on its own model again.
  expect((await service.detail(session.id)).runs.at(-1)?.model).toBe('gpt-6.2-sol');
  const started=await eventsOf(service,session.id,'run.started');
  expect(started.at(-1)).toMatchObject({model:'gpt-6.2-sol'});
  // The transcript stored for the conversation is the continued one.
  const stored=await readFile(join(f.config.home,'native-agent','sessions',session.id+'.json'),'utf8');
  expect(stored).toContain('Sol이 이어서 끝냄');
 },30000);

 it('moves a run whose account ran out of quota to another account of the provider, after a turn and without waiting',async()=>{
  const B='22222222-2222-4222-8222-222222222222';
  const {service,served}=await make((request,current)=>{
   if(current.connectionId===A)return toolResults(request).length?{fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}}:{tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'B가 이어서 끝냄'};
  },{accounts:[claudeConnection,{...claudeConnection,id:B,label:'Claude B'},codexConnection]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'목록')).toMatchObject({state:'succeeded',finalText:'B가 이어서 끝냄'});
  expect(served).toEqual([{connectionId:A,model:'claude-opus-5-5'},{connectionId:A,model:'claude-opus-5-5'},{connectionId:B,model:'claude-opus-5-5'}]);
  expect(await eventsOf(service,session.id,'run.retry')).toMatchObject([{change:'account',kind:'quota'}]);
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect((await eventsOf(service,session.id,'run.usage')).filter(item=>item.reply)).toMatchObject([
   {reply:{model:'claude-opus-5-5',connectionId:A,turn:1,stopReason:'toolUse'}},
   {reply:{model:'claude-opus-5-5',connectionId:A,turn:2,stopReason:'error'}},
   {changeReason:'한도',reply:{model:'claude-opus-5-5',connectionId:B,turn:3,stopReason:'stop'}},
  ]);
  const [done]=await eventsOf(service,session.id,'run.finished');
  expect(ModelReplySummary.array().parse(done!.replies).filter(reply=>!reply.purpose)).toMatchObject([{model:'claude-opus-5-5',turns:2,tokens:{input:20,output:10}}]);
 },30000);

 // Each case has its own store: what rests after a refusal is shared through it.
 it.each(['sign-in','paid key'] as const)('with every account of the provider out of quota, goes on at another provider\'s sign-in though it has no model of the same tier, never on a paid key (%s)',async other=>{
  const B='22222222-2222-4222-8222-222222222222',limit={fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}};
  const run=async(rest:RouterConnection[])=>{
   const {service,served,requests}=await make((request,current)=>{
    if(current.connectionId===A&&!toolResults(request).length)return {tools:[{name:'list_dir',args:{path:'.'}}]};
    return current.connectionId===A||current.connectionId===B?limit:{text:'Sol이 이어서 끝냄'};
   },{accounts:[claudeConnection,{...claudeConnection,id:B,label:'Claude B'},...rest]});
   const session=await service.createSession({});
   return {service,served,requests,session,result:await ask(service,session.id,'목록을 보고 정리해')};
  };
  if(other==='paid key'){
   const paid=await run([{...codexConnection,providerId:'openai',methodId:'api-key'}]);
   expect(paid.result.state).toBe('failed');
   expect(paid.served.map(item=>item.connectionId)).toEqual([A,A,B]);
   return;
  }
  const {service,served,requests,session,result}=await run([codexConnection]);
  expect(result).toMatchObject({state:'succeeded',finalText:'Sol이 이어서 끝냄'});
  expect(served.map(item=>item.connectionId)).toEqual([A,A,B,C]);
  expect(served.at(-1)?.model).toBe('gpt-6.2-sol');
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect(userTexts(requests.at(-1)!.request).join('\n')).toContain('[AgentOS: result of list_dir]');
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'quota',to:{connectionId:C,model:'gpt-6.2-sol'}}]);
 },30000);

 it('tries another Fable login, then subscribed Opus without repeating a completed tool',async()=>{
  const B='22222222-2222-4222-8222-222222222222',key={...claudeConnection,id:G,methodId:'api-key'};
  const withFable={...claudeConnection,models:[...claudeConnection.models,fable]};
  const {service,served,requests}=await make((request,current)=>{
   if(current.model===fable.id){
    if(current.connectionId===A&&!toolResults(request).length)return {tools:[{name:'list_dir',args:{path:'.'}}]};
    return {fail:{message:'429 Fable quota exhausted',code:'rate_limited'}};
   }
   return {text:'continued on Opus'};
  },{accounts:[withFable,{...withFable,id:B},key,codexConnection],extra:[fable]});
  const session=await service.createSession({});
  await service.setSessionModel(session.id,{connectionId:A,model:fable.id});
  expect(await ask(service,session.id,'finish after the tool')).toMatchObject({state:'succeeded',finalText:'continued on Opus'});
  expect(served).toEqual([{connectionId:A,model:fable.id},{connectionId:A,model:fable.id},{connectionId:B,model:fable.id},expect.objectContaining({model:'claude-opus-5-5'})]);
  expect([A,B]).toContain(served.at(-1)?.connectionId);
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect(userTexts(requests.at(-1)!.request).join('\n')).toContain('[AgentOS: result of list_dir]');
 },30000);

 it('continues on the configured alternate after an API credit failure without repeating effects',async()=>{
  const paid={...claudeConnection,methodId:'api-key'};
  const {service,served,requests}=await make((request,current)=>{
   if(current.connectionId===A)return toolResults(request).length?{fail:{message:'402 credit balance too low',code:'provider_billing'}}:{tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'continued elsewhere'};
  },{accounts:[paid,codexConnection],fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'check files')).toMatchObject({state:'succeeded',finalText:'continued elsewhere'});
  expect(served.map(item=>item.connectionId)).toEqual([A,A,C]);
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect((await eventsOf(service,session.id,'run.usage')).filter(item=>item.reply)).toMatchObject([
   {reply:{model:'claude-opus-5-5',connectionId:A,turn:1,stopReason:'toolUse'}},
   {reply:{model:'claude-opus-5-5',connectionId:A,turn:2,stopReason:'error'}},
   {changeReason:'대체 모델',reply:{model:'gpt-6.2-sol',connectionId:C,turn:3,stopReason:'stop'}},
  ]);
  const [done]=await eventsOf(service,session.id,'run.finished');
  expect(ModelReplySummary.array().parse(done!.replies).filter(reply=>!reply.purpose)).toMatchObject([{model:'claude-opus-5-5',turns:1,tokens:{input:10,output:5}},{model:'gpt-6.2-sol',turns:1,tokens:{input:10,output:5}}]);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'quota',reason:expect.stringContaining('credit balance')}]);
  expect(userTexts(requests.at(-1)!.request).join('\n')).toContain('[AgentOS: result of list_dir]');
  expect(await ask(service,session.id,'check again')).toMatchObject({state:'succeeded'});
  expect(served.map(item=>item.connectionId)).toEqual([A,A,C,C]);
 },30000);

 it('does not retry or switch on a non-retriable error',async()=>{
  // A request the provider refuses as invalid is the request's fault, not the connection's (a refused key is: see below).
  const {service,served}=await make(()=>({...providerError('invalid_request'),zeroUsage:true}),{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'안녕')).toMatchObject({state:'failed'});
  expect((await service.detail(session.id)).runs.at(-1)).toMatchObject({state:'failed',errorCode:'invalid_request'});
  expect(await eventsOf(service,session.id,'run.usage')).toMatchObject([{reply:{provider:'anthropic',model:'claude-opus-5-5',stopReason:'error',tokens:{total:0}}}]);
  expect(served).toHaveLength(1);
  expect(await eventsOf(service,session.id,'run.retry')).toEqual([]);
  expect(await eventsOf(service,session.id,'run.failover')).toEqual([]);
 },30000);

 it('does not retry a provider output-length stop or switch models',async()=>{
  const {service,served}=await make(()=>({text:'Partial reply',length:true}),{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'Continue')).toMatchObject({state:'failed'});
  expect(served).toHaveLength(1);
  expect(await eventsOf(service,session.id,'run.usage')).toMatchObject([{reply:{provider:'anthropic',stopReason:'length'}}]);
  expect(await eventsOf(service,session.id,'run.retry')).toEqual([]);
  expect(await eventsOf(service,session.id,'run.failover')).toEqual([]);
 },30000);

 it('moves a run whose connection refuses its key to the next model in the same run, after its turn, and says so',async()=>{
  const {service,served}=await make((request,current)=>{
   if(current.model==='claude-opus-5-5')return toolResults(request).length?{fail:{message:'authentication_error (401): authentication failed',code:'auth_failed'}}:{tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'Sol이 대신 끝냄'};
  },{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'목록')).toMatchObject({state:'succeeded',finalText:'Sol이 대신 끝냄'});
  // No retries on the refused key: the turn, the refused request, then Sol continues with the transcript.
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5','gpt-6.2-sol']);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'connection',from:{model:'claude-opus-5-5'},to:{connectionId:C,model:'gpt-6.2-sol'},text:'⚠️ Opus 5.5 연결에 문제가 있어 GPT-6.2 Sol로 대신 답합니다'}]);
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
 },30000);

 it('moves a run whose connection is broken to another account of the provider first, keeping the model',async()=>{
  const B='22222222-2222-4222-8222-222222222222';
  const {service,served}=await make((_request,current)=>current.connectionId===A?providerError('auth_failed'):{text:'B가 대신 답함'},{accounts:[claudeConnection,{...claudeConnection,id:B,label:'Claude B'},codexConnection]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'B가 대신 답함'});
  expect(served).toEqual([{connectionId:A,model:'claude-opus-5-5'},{connectionId:B,model:'claude-opus-5-5'}]);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'connection',change:'account',to:{connectionId:B,model:'claude-opus-5-5'},text:'⚠️ Claude 연결에 문제가 있어 Claude B 계정으로 대신 답합니다'}]);
  // Two accounts under the same label (the same key added twice): the notice tells them apart by id.
  const twin=await make((_request,current)=>current.connectionId===A?providerError('auth_failed'):{text:'B'},{accounts:[claudeConnection,{...claudeConnection,id:B},codexConnection]});
  const other=await twin.service.createSession({});
  expect(await ask(twin.service,other.id,'안녕')).toMatchObject({state:'succeeded',finalText:'B'});
  expect(await eventsOf(twin.service,other.id,'run.failover')).toMatchObject([{text:'⚠️ Claude ('+A.slice(0,8)+') 연결에 문제가 있어 Claude ('+B.slice(0,8)+') 계정으로 대신 답합니다'}]);
 },30000);

 it('switches when the connection service throws before the stream (unclassified provider failure, model missing on the connection)',async()=>{
  for(const error of [new AppError('provider_request_failed','Gemini: 요청이 실패했습니다 (TypeError)',503),new AppError('model_unavailable','The approved model is absent from this connection',422)]){
   const {service,served}=await make(()=>({text:'Sol 답'}),{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}],thrown:current=>current.connectionId===A?error:undefined});
   const session=await service.createSession({});
   expect(await ask(service,session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'Sol 답'});
   expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','gpt-6.2-sol']);
   expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'connection',reason:expect.stringContaining(error.code)}]);
  }
 },60000);

 it('leaves a quarantined account out while another can serve, uses it when it is the only one, and starts on a stand-in model when every account is set aside',async()=>{
  const B='22222222-2222-4222-8222-222222222222',until=new Date(Date.now()+600_000).toISOString(),since=new Date().toISOString();
  const sick:RouterConnection={...claudeConnection,health:{state:'quarantined',code:'provider_auth',reason:'Claude: API 키가 올바르지 않습니다 (401)',since,until}};
  const spread=await make(()=>({text:'ok'}),{accounts:[sick,{...claudeConnection,id:B,label:'Claude B'},codexConnection]});
  for(const message of ['하나','둘','셋'])expect(await ask(spread.service,(await spread.service.createSession({})).id,message)).toMatchObject({state:'succeeded'});
  expect(spread.served.map(item=>item.connectionId)).toEqual([B,B,B]);
  // The only Claude account is set aside and Codex is signed in: the run starts on Codex and says why.
  const moved=await make(()=>({text:'codex 답'}),{accounts:[sick,codexConnection]});
  const session=await moved.service.createSession({});
  expect(await ask(moved.service,session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'codex 답'});
  expect(moved.served).toEqual([{connectionId:C,model:'gpt-6.2-sol'}]);
  expect(await eventsOf(moved.service,session.id,'run.failover')).toMatchObject([{kind:'connection',from:{model:'claude-opus-5-5'},to:{model:'gpt-6.2-sol'},reason:'Claude: API 키가 올바르지 않습니다 (401)',text:'⚠️ Opus 5.5 연결에 문제가 있어 GPT-6.2 Sol로 대신 답합니다'}]);
  // Nothing healthy to stand in: it is still tried (quarantine never switches the only option off).
  const alone=await make(()=>({text:'혼자 답'}),{accounts:[sick]});
  expect(await ask(alone.service,(await alone.service.createSession({})).id,'안녕')).toMatchObject({state:'succeeded',finalText:'혼자 답'});
  expect(alone.served).toEqual([{connectionId:A,model:'claude-opus-5-5'}]);
 },60000);

 it('runs a conversation whose own model points at a connection that no longer exists on the default model',async()=>{
  const gone='99999999-9999-4999-8999-999999999999';
  const {service,served}=await make(()=>({text:'기본 모델이 답함'}));
  const session=await service.createSession({});
  await service.setSessionModel(session.id,{connectionId:gone,model:'claude-sonnet-5-5'});
  expect(await service.blocker(session.id)).toBeNull();
  expect(await ask(service,session.id,'안녕')).toMatchObject({state:'succeeded',finalText:'기본 모델이 답함'});
  expect(served).toEqual([{connectionId:A,model:'claude-opus-5-5'}]);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{kind:'connection',reason:expect.stringContaining('99999999'),to:{connectionId:A,model:'claude-opus-5-5'}}]);
 },30000);

 it('ends as failed when failover is off and the retries are spent',async()=>{
  const {service,served}=await make(()=>providerError(),{fallbacks:[]});
  const session=await service.createSession({});
  expect(await ask(service,session.id,'안녕')).toMatchObject({state:'failed'});
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5','claude-opus-5-5']);
 },30000);

 it('skips a model whose circuit breaker is open: the next run starts on the fallback',async()=>{
  const {service,served}=await make((_request,current)=>current.model==='claude-opus-5-5'?providerError('overloaded'):{text:'sol 답'},{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}]});
  const first=await service.createSession({});
  expect(await ask(service,first.id,'첫 번째')).toMatchObject({state:'succeeded',finalText:'sol 답'});
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5','claude-opus-5-5','gpt-6.2-sol']);
  // Opus failed three times within five minutes: the next run does not try it.
  const second=await service.createSession({});
  expect(await ask(service,second.id,'두 번째')).toMatchObject({state:'succeeded',finalText:'sol 답'});
  expect(served.slice(4).map(item=>item.model)).toEqual(['gpt-6.2-sol']);
  expect(await eventsOf(service,second.id,'run.failover')).toMatchObject([{kind:'circuit',from:{model:'claude-opus-5-5'},to:{model:'gpt-6.2-sol'}}]);
  expect((await service.fallbackChain()).model).toMatchObject({model:'claude-opus-5-5',open:true});
 },30000);

 it('moves a sub-agent along the chain of its tier',async()=>{
  const {service,served}=await make((request,current):Turn=>{
   if(isChild(request))return current.model==='claude-haiku-5-5'?providerError('overloaded'):{text:'done on '+current.model};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'가벼운 일',tier:'light'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results.find(item=>item.name==='spawn_agent')!.text)![1]!;
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]};
   return {text:results.find(item=>item.name==='wait_agent')!.text};
  });
  const session=await service.createSession({});
  const result=await ask(service,session.id,'나눠서');
  expect(result.finalText).toContain('done on gpt-6-luna');
  expect(served.filter(item=>item.model!=='claude-opus-5-5').map(item=>item.model)).toEqual(['claude-haiku-5-5','claude-haiku-5-5','claude-haiku-5-5','gpt-6-luna']);
  expect(await eventsOf(service,session.id,'run.failover')).toMatchObject([{tier:'light',from:{model:'claude-haiku-5-5'},to:{model:'gpt-6-luna'},text:'⚠️ Haiku 5.5 오류로 GPT-6 Luna로 전환'}]);
 },30000);

 it('a manager sets the chain with agentos_settings (agent.fallbacks), and auto clears it',async()=>{
  const {service}=await make(request=>settingsScript(request));
  const audits:{type:string;payload:Record<string,unknown>}[]=[];
  installAgentOSSettings(service,{agent:service,store:f.store,audit:async(type,payload)=>{audits.push({type,payload});}});
  const session=await service.createSession({});
  const set=await ask(service,session.id,'SET agent.fallbacks "gpt-6.2-sol"');
  expect(set.finalText).toContain('변경했습니다: agent.fallbacks "auto" → ');
  expect((await service.status()).config.fallbacks).toEqual([{connectionId:C,model:'gpt-6.2-sol'}]);
  expect(audits[0]).toMatchObject({type:'agentos_settings.set',payload:{key:'agent.fallbacks',old:'auto',status:'applied'}});
  // gemini-4-pro is not offered by any signed-in connection here.
  const unknown=await ask(service,session.id,'SET agent.fallbacks ["gpt-6-terra","gemini-4-pro"]');
  expect(unknown.finalText).toContain('gemini-4-pro');
  const off=await ask(service,session.id,'SET agent.fallbacks "off"');
  expect(off.finalText).toContain('→ []');
  expect((await service.status()).config.fallbacks).toEqual([]);
  await ask(service,session.id,'SET agent.fallbacks "auto"');
  expect((await service.status()).config).not.toHaveProperty('fallbacks');
  expect(await service.fallbackChain()).toMatchObject({mode:'auto',model:{model:'claude-opus-5-5'},chain:[{model:'claude-sonnet-5-5'},{model:'gpt-6.2-sol',provider:'Codex'}]});
 },60000);
});
