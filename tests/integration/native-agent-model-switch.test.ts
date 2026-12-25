import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import type {AgentMessage} from '@earendil-works/pi-agent-core';
import {appendEvent} from '@agent-os/db';
import {applyRunStatus,newRunStatus,runStatusLine} from '@agent-os/contracts/native-run-status';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {switchedView} from '../../apps/control/src/native-model-switch.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {buildRunTree,consoleHistoryReducer} from '../../apps/web/src/task-console-model.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * A model chosen while a conversation works (native-model-switch.ts): never refused, applied from the run's next model request. Two
 * scripted providers (Claude on A, Codex on C); every model request records which account and model served it.
 */
const A='11111111-1111-4111-8111-111111111111',C='33333333-3333-4333-8333-333333333333';
const spec=(id:string,name:string,provider:string,api:string,extra:Partial<z.infer<typeof ModelSpec>>={}):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider,api,reasoning:true,...extra});
// Haiku has a small window: switching to it with a long transcript compacts before its first request.
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5','anthropic','anthropic-messages',{contextWindow:20000}),spec('claude-opus-5-5','Claude Opus 5.5','anthropic','anthropic-messages')];
const codex=[spec('gpt-6.2-sol','GPT-6.2 Sol','openai-codex','openai-responses')];
const claudeConnection:RouterConnection={id:A,label:'Claude',providerId:'anthropic',status:'configured',models:claude.map(({id,name})=>({id,name}))};
const codexConnection:RouterConnection={id:C,label:'Codex',providerId:'openai-codex',status:'configured',models:codex.map(({id,name})=>({id,name}))};
const messagesOf=(request:ModelStreamRequest)=>(request.context as {messages:Record<string,unknown>[]}).messages;
const isSummary=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You compress');
const isChild=(request:ModelStreamRequest)=>systemPromptOf(request).includes('agent started by AgentOS Agent');

describe('a model chosen while the run works: the request view',()=>{
 const opus={provider:'anthropic',api:'anthropic-messages',id:'claude-opus-5-5'},sol={provider:'openai-codex',api:'openai-responses',id:'gpt-6.2-sol'};
 const reply=(model:typeof opus,content:unknown[],extra:Record<string,unknown>={})=>({role:'assistant',content,api:model.api,provider:model.provider,model:model.id,stopReason:content.some(block=>(block as {type:string}).type==='toolCall')?'toolUse':'stop',timestamp:1,usage:{},...extra});
 const user=(text:string)=>({role:'user',content:[{type:'text',text}],timestamp:1});
 const result=(id:string,text:string)=>({role:'toolResult',toolCallId:id,toolName:'list_dir',content:[{type:'text',text}],isError:false,timestamp:1});

 it('leaves a transcript of the model\'s own replies untouched (the same array)',()=>{
  const messages=[user('a'),reply(opus,[{type:'thinking',thinking:'t',thinkingSignature:'sig'},{type:'toolCall',id:'c1',name:'list_dir',arguments:{}}]),result('c1','ok')] as unknown as AgentMessage[];
  expect(switchedView(messages,opus,true)).toBe(messages);
 });

 it('drops reasoning, signatures and replay state of another model\'s replies and writes out the tool loop it started',()=>{
  const messages=[
   user('earlier'),
   reply(opus,[{type:'thinking',thinking:'old',thinkingSignature:'sig-1'},{type:'text',text:'done before',textSignature:'msg_1'}],{providerReplay:{v:1},responseId:'r1'}),
   user('now'),
   reply(opus,[{type:'thinking',thinking:'',thinkingSignature:'encrypted'},{type:'text',text:'looking'},{type:'toolCall',id:'c1',name:'list_dir',arguments:{path:'.'},thoughtSignature:'ts'}]),
   result('c1','a.txt'),
   // The new model's own loop after the written-out one stays a native tool loop.
   reply(sol,[{type:'toolCall',id:'c2',name:'list_dir',arguments:{path:'b'}}]),
   result('c2','b.txt'),
  ] as unknown as AgentMessage[];
  const view=switchedView(messages,sol,true) as unknown as Record<string,unknown>[];
  const text=JSON.stringify(view);
  expect(text).not.toContain('thinking');expect(text).not.toContain('Signature');expect(text).not.toContain('providerReplay');expect(text).not.toContain('responseId');
  expect(view.map(message=>message.role)).toEqual(['user','assistant','user','assistant','user','assistant','toolResult']);
  expect(view[3]!.content).toEqual([{type:'text',text:'looking'},{type:'text',text:'[AgentOS: tool call list_dir {"path":"."}]'}]);
  expect(view[3]!.stopReason).toBe('stop');
  expect(JSON.stringify(view[4]!.content)).toContain('[AgentOS: result of list_dir]\\na.txt');
  expect(view[5]!.content).toEqual([{type:'toolCall',id:'c2',name:'list_dir',arguments:{path:'b'}}]);
  // The transcript itself is not changed.
  expect(JSON.stringify(messages)).toContain('sig-1');
 });

 it('writes out the loop\'s calls made without reasoning when the same model starts to reason (effort turned on)',()=>{
  const messages=[user('now'),reply(opus,[{type:'toolCall',id:'c1',name:'list_dir',arguments:{}}],{thinkingLevel:'off'}),result('c1','ok')] as unknown as AgentMessage[];
  expect(switchedView(messages,opus,false)).toBe(messages);
  const view=switchedView(messages,opus,true) as unknown as Record<string,unknown>[];
  expect(view.map(message=>message.role)).toEqual(['user','assistant','user']);
 });

 it('folds pending, applied and cancelled changes into the status line and the web timeline',()=>{
  const status=newRunStatus();
  applyRunStatus(status,{type:'run.started',payload:{model:'claude-opus-5-5',modelName:'Claude Opus 5.5',effort:'medium'}});
  applyRunStatus(status,{type:'run.model_changed',payload:{state:'pending',to:{model:'gpt-6.2-sol',name:'GPT-6.2 Sol'}}});
  expect(runStatusLine(status)).toBe('🧠 Claude Opus 5.5 · effort medium · 다음 턴: GPT-6.2 Sol');
  applyRunStatus(status,{type:'run.model_changed',payload:{state:'cancelled'}});
  expect(runStatusLine(status)).toBe('🧠 Claude Opus 5.5 · effort medium');
  applyRunStatus(status,{type:'run.model_changed',payload:{state:'pending',to:{model:'gpt-6.2-sol',name:'GPT-6.2 Sol'}}});
  applyRunStatus(status,{type:'run.model_changed',payload:{state:'applied',from:{model:'claude-opus-5-5'},to:{model:'gpt-6.2-sol',name:'GPT-6.2 Sol'},effort:{from:'medium',to:'high'},turn:3}});
  expect(runStatusLine(status)).toBe('🧠 GPT-6.2 Sol · effort high');
  const at=new Date().toISOString(),run='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',session='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const event=(seq:number,payload:Record<string,unknown>)=>({seq,sessionId:session,runId:run,parentRunId:null,role:'main',type:'run.model_changed',payload,at});
  let history=consoleHistoryReducer({sessionId:session,lastSeq:0,truncated:false,events:[],runs:new Map([[run,{id:run,sessionId:session,parentRunId:null,role:'main',prompt:'p',state:'running',finalText:null,errorCode:null,errorMessage:null,model:'claude-opus-5-5',totalTokens:0,turns:0,createdAt:at,startedAt:at,finishedAt:null,attachments:[]}]])},{type:'event',event:event(1,{state:'pending',to:{model:'gpt-6.2-sol'},text:'다음 턴부터 GPT-6.2 Sol(으)로 바뀝니다'}) as never})!;
  history=consoleHistoryReducer(history,{type:'event',event:event(2,{state:'applied',to:{model:'gpt-6.2-sol'},turn:2,text:'🔁 2번째 턴부터 GPT-6.2 Sol(으)로 이어서 작업합니다 (Opus 5.5에서 변경)'}) as never})!;
  const [view]=buildRunTree(history);
  expect(view!.timeline).toEqual([{kind:'notice',id:'model-2',text:'🔁 2번째 턴부터 GPT-6.2 Sol(으)로 이어서 작업합니다 (Opus 5.5에서 변경)',at}]);
  expect(view!.attempt?.model).toBe('gpt-6.2-sol');
 });
});

describe('a model chosen while the run works: runs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:(request:ModelStreamRequest,served:{connectionId:string;model:string})=>Turn,{fallbacks,errors=[]}:{fallbacks?:{connectionId:string;model:string}[];errors?:unknown[]}={}){
  const served:{connectionId:string;model:string}[]=[],requests:{model:string;request:ModelStreamRequest}[]=[];
  let current={connectionId:'',model:''};
  const base=scriptedModel(request=>decide(request,current),[...claude,...codex]);
  const api:NativeModels={
   connections:async()=>({items:[claudeConnection,codexConnection]}),
   models:async connectionId=>({items:connectionId===C?codex:claude}),
   async *streamApproved(connectionId,modelId,request,authority,limit){
    current={connectionId,model:modelId};
    if(!systemPromptOf(request).startsWith('You write the title')){served.push(current);requests.push({model:modelId,request});}
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]},onError:error=>errors.push(error)});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false,...fallbacks?{fallbacks}:{}});
  return {service,served,requests};
 }
 const gate=()=>{let open!:()=>void;const promise=new Promise<void>(resolve=>{open=resolve;});return {promise,open};};
 const until=async(check:()=>boolean,what:string)=>{for(let index=0;index<400&&!check();index++)await new Promise(resolve=>setTimeout(resolve,25));if(!check())throw new Error('timed out: '+what);};
 const command=async(service:NativeAgentService,sessionId:string,message:string)=>(await service.completion((await service.submit(sessionId,{message,idempotencyKey:message.slice(0,40)+Math.random()})).runId,AbortSignal.timeout(20_000))).finalText??'';
 const eventsOf=async(service:NativeAgentService,sessionId:string,type:string)=>(await service.detail(sessionId)).events.filter(event=>event.type===type).map(event=>event.payload);
 const conversation=(served:{model:string}[],requests:{request:ModelStreamRequest}[])=>served.filter((_item,index)=>!isSummary(requests[index]!.request)).map(item=>item.model);

 it('keeps a named Astra on its explicitly selected API route and rejects the stale sign-in binding',async()=>{
  const {service}=await make(()=>({text:'fixture reply'}));
  const key='44444444-4444-4444-8444-444444444444';
  const subModels=[spec('gpt-6.2-astra','GPT-6.2 Astra','openai','openai-chatgpt-responses')];
  const apiModels=[spec('gpt-6.3-astra','GPT-6.3 Astra','openai','openai-responses')];
  const models=service.options.models;
  models.connections=async()=>({items:[claudeConnection,{id:C,providerId:'openai',methodId:'oauth',status:'configured',models:subModels},{id:key,providerId:'openai',methodId:'api-key',status:'configured',models:apiModels}]});
  models.models=async id=>({items:id===key?apiModels:id===C?subModels:claude});
  const stream=scriptedModel(()=>({text:'fixture reply'}),[...claude,...subModels,...apiModels]);
  const calls:{connectionId:string;model:string}[]=[];
  models.streamApproved=async function*(id,model,request,auth,limit){
   if(model==='gpt-6.3-astra')calls.push({connectionId:id,model});
   yield* stream.api.streamApproved(id,model,request,auth,limit);
  };
  const session=await service.createSession({});
  await command(service,session.id,'/model '+C+'/gpt-6.2-astra');
  expect(await command(service,session.id,'/model')).toContain('OpenAI API (별도 과금)');
  expect(await command(service,session.id,'/model gpt-6.3-astra')).toContain('GPT-6.3 Astra 사용 여부를 아직 확인하지 못했습니다');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:C,model:'gpt-6.2-astra'});
  expect(calls).toEqual([]);
  await command(service,session.id,'/model openai-api/gpt-6.3-astra');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:key,model:'gpt-6.3-astra'});
  expect(await command(service,session.id,'hello Astra')).toBe('fixture reply');
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every(call=>call.connectionId===key&&call.model==='gpt-6.3-astra')).toBe(true);
  await f.db.sql`UPDATE native_sessions SET connection_id=${C} WHERE id=${session.id}`;
  expect(await service.blocker(session.id)).toContain('GPT-6.3 Astra 사용 여부를 아직 확인하지 못했습니다');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:C,model:'gpt-6.3-astra'});
  await expect(service.submit(session.id,{message:'stale binding',idempotencyKey:'stale'})).rejects.toThrow(/GPT-6.3 Astra/);
 });

 it('checks an explicitly picked ChatGPT sign-in once and never calls its paid counterpart',async()=>{
  const {service}=await make(()=>({text:'fake'})),models=service.options.models;
  const paid='44444444-4444-4444-8444-444444444444';
  const astra=spec('gpt-6.3-astra','GPT-6.3 Astra','openai','openai-chatgpt-responses');
  const checked:string[]=[];
  let confirmed=false;
  models.connections=async()=>({items:[claudeConnection,{id:C,providerId:'openai',methodId:'oauth',status:'configured',models:confirmed?[astra]:[]},{id:paid,providerId:'openai',methodId:'api-key',status:'configured',models:[astra]}]});
  models.models=async id=>({items:id===C?(confirmed?[astra]:[]):id===paid?[astra]:claude});
  models.checkModelAccess=async(id,input,authority)=>{await authority.assertCurrent();expect(input.modelId).toBe(astra.id);checked.push(id);confirmed=true;return {state:'confirmed',message:'확인했습니다.'};};
  const session=await service.createSession({});
  expect((await service.sideCommand({sessionId:session.id,message:'/model'})).text).toContain('아직 확인하지 못했습니다');
  expect(checked).toEqual([]);
  const message='/model '+C+'/'+astra.id;
  expect((await service.sideCommand({sessionId:session.id,message})).text).toContain('확인했습니다');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:C,model:astra.id});
  await service.sideCommand({sessionId:session.id,message});
  expect(checked).toEqual([C]);
 });

 it('to another provider: the turn in progress ends on the old model, the next turn runs on the new one with a portable transcript',async()=>{
  const held=gate();
  const {service,served,requests}=await make((request,current)=>{
   if(current.model==='claude-opus-5-5'&&!toolResults(request).length)return {hiddenThinking:true,text:'목록을 봅니다',tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise};
   return {text:'Sol이 마무리'};
  });
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'정리해줘',idempotencyKey:'r1'});
  await until(()=>served.length===1,'first request');
  const answer=await command(service,session.id,'/model openai-codex/gpt-6.2-sol');
  expect(answer).toContain('다음 턴부터 GPT-6.2 Sol(으)로 바뀝니다');
  expect(answer).not.toContain('바꿀 수 없습니다');
  // Stored at once: the next run and new sub-agents use it.
  expect(await service.getSession(session.id)).toMatchObject({connectionId:C,model:'gpt-6.2-sol'});
  held.open();
  const result=await service.completion(running.runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'Sol이 마무리'});
  expect(served).toEqual([{connectionId:A,model:'claude-opus-5-5'},{connectionId:C,model:'gpt-6.2-sol'}]);
  // The tool of the old model's turn ran once, in the same run (no restart, no retry).
  expect(await eventsOf(service,session.id,'tool.start')).toHaveLength(1);
  expect(await eventsOf(service,session.id,'run.retry')).toEqual([]);
  const sol=messagesOf(requests[1]!.request),text=JSON.stringify(sol);
  expect(text).not.toContain('thinking');expect(text).not.toContain('encrypted-reasoning');
  expect(sol.some(message=>message.role==='toolResult')).toBe(false);
  expect(userTexts(requests[1]!.request).join('\n')).toContain('[AgentOS: result of list_dir]');
  expect(text).toContain('[AgentOS: tool call list_dir');
  const changes=await eventsOf(service,session.id,'run.model_changed');
  expect(changes).toMatchObject([
   {state:'pending',from:{model:'claude-opus-5-5',name:'Opus 5.5'},to:{connectionId:C,model:'gpt-6.2-sol',name:'GPT-6.2 Sol'},text:'다음 턴부터 GPT-6.2 Sol(으)로 바뀝니다'},
   {state:'applied',from:{connectionId:A,model:'claude-opus-5-5'},to:{connectionId:C,model:'gpt-6.2-sol',name:'GPT-6.2 Sol'},turn:2,text:'🔁 2번째 턴부터 GPT-6.2 Sol(으)로 이어서 작업합니다 (Opus 5.5에서 변경)'},
  ]);
  // Usage per request with the model that served it; the run records the model it ended on.
  const usage=(await f.db.sql`SELECT payload FROM native_events WHERE run_id=${running.runId} AND type='model.usage' ORDER BY seq`).map(row=>(typeof row.payload==='string'?JSON.parse(row.payload):row.payload) as {model:string;source:string;connectionId:string});
  expect(usage.filter(item=>item.source==='main').map(item=>[item.connectionId,item.model])).toEqual([[A,'claude-opus-5-5'],[C,'gpt-6.2-sol']]);
  expect((await service.detail(session.id)).runs.find(run=>run.id===running.runId)?.model).toBe('gpt-6.2-sol');
  // The next message runs on the new model from its start.
  await command(service,session.id,'다음');
  expect(served.at(-1)).toEqual({connectionId:C,model:'gpt-6.2-sol'});
 },30000);

 it('within the provider: the next turn runs on the new model, and the newest of several choices wins',async()=>{
  const held=gate();
  const {service,served}=await make((request,current)=>current.model==='claude-opus-5-5'&&!toolResults(request).length?{tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise}:{text:'끝'});
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'정리해줘',idempotencyKey:'r1'});
  await until(()=>served.length===1,'first request');
  expect(await command(service,session.id,'/model openai-codex/gpt-6.2-sol')).toContain('다음 턴부터 GPT-6.2 Sol');
  expect(await command(service,session.id,'/model claude-haiku-5-5')).toContain('다음 턴부터 Haiku 5.5(으)로 바뀝니다');
  held.open();
  expect((await service.completion(running.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-haiku-5-5']);
  expect((await eventsOf(service,session.id,'run.model_changed')).map(payload=>[payload.state,(payload.to as {model?:string}|undefined)?.model])).toEqual([['pending','gpt-6.2-sol'],['pending','claude-haiku-5-5'],['applied','claude-haiku-5-5']]);
 },30000);

 it('a pending change can be cancelled: the run goes on with its model and the conversation\'s choice goes back',async()=>{
  const held=gate();
  const {service,served}=await make((request,current)=>current.model==='claude-opus-5-5'&&!toolResults(request).length?{tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise}:{text:'끝'});
  const session=await service.createSession({});
  expect(await command(service,session.id,'/model cancel')).toBe('기다리는 모델 변경이 없습니다.');
  const running=await service.submit(session.id,{message:'정리해줘',idempotencyKey:'r1'});
  await until(()=>served.length===1,'first request');
  await command(service,session.id,'/model openai-codex/gpt-6.2-sol');
  expect(await command(service,session.id,'/model cancel')).toBe('다음 턴 모델 변경을 취소했습니다. 진행 중인 작업은 Opus 5.5(으)로 계속합니다.');
  expect(await service.getSession(session.id)).toMatchObject({connectionId:null,model:null});
  held.open();
  expect((await service.completion(running.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(served.map(item=>item.model)).toEqual(['claude-opus-5-5','claude-opus-5-5']);
  expect((await eventsOf(service,session.id,'run.model_changed')).map(payload=>payload.state)).toEqual(['pending','cancelled']);
  // The web's cancel (PUT …/model/cancel) is the same call: nothing waits any more.
  expect(await service.cancelPendingModel(session.id)).toEqual({cancelled:false,runName:null});
 },30000);

 it('compacts before the first request of a model with a smaller window',async()=>{
  const held=gate();
  const summary='요약: 사용자가 긴 자료를 보냈다. '+'세부 '.repeat(100);
  const {service,served,requests}=await make((request,current)=>{
   if(isSummary(request))return {text:summary,input:2000};
   // The provider's count is what compaction measures: 12 000 tokens fit Opus's window, not Haiku's.
   if(current.model==='claude-opus-5-5'&&userTexts(request).at(-1)==='계속'&&!toolResults(request).length)return {tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise,input:12000};
   return {text:'답변',input:12000};
  });
  const session=await service.createSession({});
  await command(service,session.id,'가'.repeat(12000));
  expect(await eventsOf(service,session.id,'run.compacted')).toEqual([]);
  const running=await service.submit(session.id,{message:'계속',idempotencyKey:'r2'});
  await until(()=>served.length===2,'held request');
  await command(service,session.id,'/model claude-haiku-5-5');
  held.open();
  expect((await service.completion(running.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  // The summary is written by the new model, measured against its 20 000-token window, before its first conversation request.
  const [compacted]=await eventsOf(service,session.id,'run.compacted');
  expect(compacted).toMatchObject({trigger:'auto',contextWindow:20000,model:'claude-haiku-5-5'});
  expect(conversation(served,requests)).toEqual(['claude-opus-5-5','claude-opus-5-5','claude-haiku-5-5']);
  const last=requests.at(-1)!.request;
  expect(userTexts(last).join('\n')).not.toContain('가'.repeat(12000));
  expect(JSON.stringify(messagesOf(last))).toContain('요약: 사용자가 긴 자료를 보냈다');
 },30000);

 it('a sub-agent already working keeps its model; the parent switches from its next turn',async()=>{
  const child=gate();
  const {service,served,requests}=await make(request=>{
   const results=toolResults(request);
   if(isChild(request))return results.length?{text:'자식 결과'}:{tools:[{name:'list_dir',args:{path:'.'}}],hold:child.promise};
   // After the switch the old model's loop reaches the new one as text, so the script reads the whole request.
   const seen=JSON.stringify(messagesOf(request));
   if(seen.includes('자식 결과'))return {text:'최종 보고'};
   const runId=/agent ([0-9a-f-]{36})/.exec(seen)?.[1];
   // heavy: Claude Opus (Codex offers only GPT-6.2 Sol, a standard model in the tier table), so the child starts on another model than the switch's.
   if(!runId)return {tools:[{name:'spawn_agent',args:{role:'task',task:'조사 작업',tier:'heavy'}}]};
   return {tools:[{name:'wait_agent',args:{runId}}]};
  });
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'조사해줘',idempotencyKey:'r1'});
  await until(()=>requests.some(item=>isChild(item.request))&&served.length>=3,'child started, parent waiting');
  expect(await command(service,session.id,'/model openai-codex/gpt-6.2-sol')).toContain('다음 턴부터 GPT-6.2 Sol');
  child.open();
  expect(await service.completion(running.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'최종 보고'});
  const childModels=requests.filter(item=>isChild(item.request)).map(item=>item.model),parentModels=requests.filter(item=>!isChild(item.request)).map(item=>item.model);
  // Both of the child's requests (before and after the change) on the model it started on.
  expect(childModels).toHaveLength(2);expect(new Set(childModels).size).toBe(1);expect(childModels[0]).not.toBe('gpt-6.2-sol');
  expect(parentModels).toEqual(['claude-opus-5-5','claude-opus-5-5','gpt-6.2-sol']);
 },30000);

 it('an effort changed while the run works applies from its next request',async()=>{
  const held=gate();
  const {service,requests}=await make((request,current)=>current.model==='claude-opus-5-5'&&!toolResults(request).length?{tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise}:{text:'끝'});
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'정리해줘',idempotencyKey:'r1'});
  await until(()=>requests.length===1,'first request');
  const config=(await service.status()).config;
  await service.updateConfig({...config,effort:'high'});
  held.open();
  expect((await service.completion(running.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  const reasoning=requests.map(item=>(item.request.options as {reasoning?:string}).reasoning);
  expect(reasoning[1]).toBe('high');expect(reasoning[0]).not.toBe('high');
  expect(await eventsOf(service,session.id,'run.model_changed')).toMatchObject([{state:'applied',effort:{from:reasoning[0],to:'high'},turn:2}]);
 },30000);

 it('after a failover the stream is checked against the model that stands in, and a later change applies on top of it',async()=>{
  const held=gate(),errors:unknown[]=[];
  let opusCalls=0;
  const {service,served}=await make((request,current)=>{
   if(current.model==='claude-opus-5-5'){opusCalls++;return {fail:{message:'Provider returned an error',code:'provider_error'}};}
   if(current.model==='gpt-6.2-sol'&&!toolResults(request).length)return {tools:[{name:'list_dir',args:{path:'.'}}],hold:held.promise};
   return {text:'Haiku가 마무리'};
  },{fallbacks:[{connectionId:C,model:'gpt-6.2-sol'}],errors});
  const session=await service.createSession({});
  const running=await service.submit(session.id,{message:'정리해줘',idempotencyKey:'r1'});
  await until(()=>served.some(item=>item.model==='gpt-6.2-sol'),'stand-in request');
  expect(await command(service,session.id,'/model claude-haiku-5-5')).toContain('진행 중인 작업은 GPT-6.2 Sol(으)로 이번 턴을 마치고, **다음 턴부터 Haiku 5.5(으)로 바뀝니다.**');
  held.open();
  expect(await service.completion(running.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'Haiku가 마무리'});
  expect(opusCalls).toBeGreaterThan(0);
  expect(served.map(item=>item.model).filter(model=>model!=='claude-opus-5-5')).toEqual(['gpt-6.2-sol','claude-haiku-5-5']);
  expect(JSON.stringify(errors.map(error=>error instanceof Error?error.message:String(error)))).not.toMatch(/identity|differs/);
  expect((await eventsOf(service,session.id,'run.model_changed')).at(-1)).toMatchObject({state:'applied',from:{model:'gpt-6.2-sol'},to:{model:'claude-haiku-5-5'}});
 },30000);
});
