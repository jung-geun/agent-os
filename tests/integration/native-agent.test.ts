import {mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEnvironment,NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,nativeLimits,withoutSignedReasoning} from '../../apps/control/src/native-agent.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
import type {MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';
import {buildTurns,exportConversation,exportHtml,exportMarkdown} from '../../apps/control/src/native-export.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn,nativeLightSpec} from './native-model.ts';

// Real SQLite migration, real Pi agent loop, real tools and real files. Only the model is scripted; no network, Docker or production state.
describe('native Pi agent service',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(model:ReturnType<typeof scriptedModel>,kind:NativeEnvironment['kind']='bare_metal',configure=true){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind,evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  if(configure)await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=async(service:NativeAgentService,sessionId:string,message:string,key:string=randomUUID())=>service.submit(sessionId,{message,idempotencyKey:key});
 const finish=async(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const events=async(service:NativeAgentService,sessionId:string)=>(await service.detail(sessionId)).events;
 const finalAnswer=(text:string):Turn=>({text});
 const pgrepFinds=(pattern:string)=>{try{return execFileSync('pgrep',['-f',pattern]).toString().trim()!=='';}catch{return false;}};

 describe('slash commands',()=>{
  const fastSpec={...nativeSpec,id:'fixture-fast',name:'Fixture fast model',api:'openai-responses',provider:'openai',reasoning:true,contextWindow:400000};
  const answer=async(service:NativeAgentService,sessionId:string,message:string)=>{const accepted=await send(service,sessionId,message);expect(accepted).toMatchObject({state:'succeeded',position:0});return (await finish(service,accepted.runId)).finalText??'';};

  it('answers a command without the model, records it as a reply and works while the agent is off',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok'),[nativeSpec,fastSpec]),service=await make(model,'bare_metal',false),session=await service.createSession({});
   expect(await answer(service,session.id,'/help')).toContain('/model');
   expect(await answer(service,session.id,'/model')).toMatch(/Fixture fast model[\s\S]*\/model <이름>/);
   expect(await answer(service,session.id,'/model fixture')).toContain('여러 모델이 맞습니다');
   expect(await answer(service,session.id,'/model nothing-like-it')).toContain('맞는 모델이 없습니다');
   expect(await answer(service,session.id,'/model fixture-fast')).toContain('바꿨습니다');
   // The choice belongs to this conversation; the default stays as it was.
   expect(await service.getSession(session.id)).toMatchObject({connectionId,model:'fixture-fast'});
   expect((await service.status()).config).toMatchObject({enabled:false,connectionId:null,model:null});
   const detail=await service.detail(session.id);
   expect(detail.runs.every(run=>run.state==='succeeded'&&run.turns===0)).toBe(true);
   expect(detail.events.filter(event=>event.runId===detail.runs[0]!.id).map(event=>event.type)).toEqual(['run.started','message.final','run.finished']);
   // A repeated key is the same command, not a second one.
   const once=await send(service,session.id,'/usage','usage-key'),again=await send(service,session.id,'/usage','usage-key');
   expect(again.runId).toBe(once.runId);
   expect(model.requests).toHaveLength(0);
  });

  it('sends a message whose first word is not a command to the agent, and a session that only ran commands starts normally',async()=>{
   const model=scriptedModel(request=>finalAnswer('읽음: '+userTexts(request).at(-1))),service=await make(model),session=await service.createSession({});
   await answer(service,session.id,'/usage');
   const result=await finish(service,(await send(service,session.id,'/etc/hosts 봐줘')).runId);
   expect(result).toMatchObject({state:'succeeded',finalText:'읽음: /etc/hosts 봐줘'});
   // Commands never enter the model's context.
   expect(userTexts(model.requests[0]!)).toEqual(['/etc/hosts 봐줘']);
  });

  it('applies effort and fast mode to the next requests only where the model supports them',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok'),[nativeSpec,fastSpec]),service=await make(model),session=await service.createSession({});
   expect(await answer(service,session.id,'/effort high')).toContain('추론 강도는');
   expect(await answer(service,session.id,'/fast on')).toContain('효과가 없습니다');
   expect(await answer(service,session.id,'/effort turbo')).toContain('중 하나입니다');
   await finish(service,(await send(service,session.id,'anthropic 모델로')).runId);
   expect(model.requests[0]!.options).not.toHaveProperty('reasoning');
   expect(model.requests[0]!.options).not.toHaveProperty('serviceTier');
   await answer(service,session.id,'/model fixture-fast');
   await answer(service,session.id,'/effort high');
   await finish(service,(await send(service,session.id,'openai 모델로')).runId);
   expect(model.requests[1]!.options).toMatchObject({reasoning:'high',serviceTier:'priority'});
   expect(await answer(service,session.id,'/usage')).toMatch(/추론 강도: high · 빠른 모드: 켜짐/);
   await answer(service,session.id,'/fast off');await answer(service,session.id,'/effort off');
   await finish(service,(await send(service,session.id,'다시')).runId);
   expect(model.requests[2]!.options).not.toHaveProperty('serviceTier');
   expect(model.requests[2]!.options).not.toHaveProperty('reasoning');
  });

  it('clears the conversation context, keeps the old transcript and resets the context meter',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
   await finish(service,(await send(service,session.id,'기억해: 42')).runId);
   expect(await answer(service,session.id,'/usage')).toMatch(/컨텍스트: \d+ \/ 200,000 토큰/);
   expect(await answer(service,session.id,'/clear')).toContain('맥락을 비웠습니다');
   const files=execFileSync('ls',[join(f.config.home,'native-agent/sessions')]).toString();
   expect(files).toMatch(new RegExp(session.id+'\\.\\d+\\.cleared\\.json'));
   expect((await service.detail(session.id)).events.filter(event=>event.type==='run.usage').at(-1)!.payload).toMatchObject({contextTokens:0,contextWindow:200000});
   await finish(service,(await send(service,session.id,'뭐였지?')).runId);
   expect(userTexts(model.requests.at(-1)!)).toEqual(['뭐였지?']);
  });

  it('answers a command that arrives from an external channel, so the channel replies with its text',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model);
   const accepted=await service.submitExternal({channel:'discord',externalRef:'channel-1',title:'DM',message:'/fast',idempotencyKey:'discord:1'});
   expect(accepted.state).toBe('succeeded');
   expect(await finish(service,accepted.runId)).toMatchObject({state:'succeeded',finalText:expect.stringContaining('빠른 모드'),question:null});
   expect(model.requests).toHaveLength(0);
  });

  it('runs each conversation on its own model or the default, and children on their parent run\'s model',async()=>{
   const model=scriptedModel(request=>toolResults(request).length||!userTexts(request).at(-1)?.includes('위임')?finalAnswer('ok'):{tools:[{name:'spawn_agent',args:{role:'task',task:'하위 작업'}}]},[nativeSpec,fastSpec]);
   const service=await make(model),mine=await service.createSession({}),plain=await service.createSession({});
   await answer(service,mine.id,'/model fixture-fast');
   const started=async(sessionId:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='run.started'&&!event.payload.command).at(-1)!.payload.model;
   await finish(service,(await send(service,mine.id,'첫 번째')).runId);
   await finish(service,(await send(service,plain.id,'첫 번째')).runId);
   expect(await started(mine.id)).toBe('fixture-fast');
   expect(await started(plain.id)).toBe(nativeSpec.id);
   // Changing the default moves only conversations that follow it.
   await service.updateConfig({enabled:true,connectionId,model:'fixture-fast',restrictToWorkspace:false});
   await answer(service,mine.id,'/model fixture-native');
   await finish(service,(await send(service,plain.id,'두 번째')).runId);
   await finish(service,(await send(service,mine.id,'위임해줘')).runId);
   expect(await started(plain.id)).toBe('fixture-fast');
   expect(await started(mine.id)).toBe(nativeSpec.id);
   const child=(await service.detail(mine.id)).runs.find(run=>run.parentRunId!==null)!;
   expect(child.model).toBe(nativeSpec.id);
   expect(await answer(service,mine.id,'/model default')).toContain('기본 모델');
   expect(await service.getSession(mine.id)).toMatchObject({connectionId:null,model:null});
   await expect(service.setSessionModel(mine.id,{connectionId,model:null})).rejects.toMatchObject({status:422});
   await expect(service.setSessionModel(mine.id,{connectionId,model:'no-such-model'})).rejects.toMatchObject({code:'model_unavailable'});
   await expect(service.setSessionModel(child.sessionId,{connectionId,model:nativeSpec.id})).rejects.toMatchObject({code:'subsession_read_only'});
  });

  it('keeps a running conversation on its model when the default moves to another connection',async()=>{
   let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
   const model=scriptedModel(()=>({hold:gate,text:'done'})),service=await make(model),session=await service.createSession({});
   const other='0b6f2c9e-4d7a-4f1e-8c3b-2a9d5e7f1c40',baseModels=model.api.models;
   model.api.models=async id=>id===other?{items:[{...nativeSpec,id:'other-model'}]}:baseModels(id);
   const running=await send(service,session.id,'오래 걸리는 일');
   await new Promise(resolve=>setTimeout(resolve,150));
   await service.updateConfig({enabled:true,connectionId:other,model:'other-model',restrictToWorkspace:false});
   release();
   expect((await finish(service,running.runId)).state).toBe('succeeded');
  });

  it('judges whether a conversation can take messages by the model it uses',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok'),[nativeSpec,fastSpec]),service=await make(model),session=await service.createSession({});
   await answer(service,session.id,'/model fixture-fast');
   const base=model.api.connections;
   // The default model disappears from the connection; the conversation with its own model keeps working.
   model.api.connections=async()=>({items:(await base()).items.map(item=>({...item,models:item.models.filter(option=>option.id!==nativeSpec.id)}))});
   expect((await service.status()).blocker).toMatch(/더 이상 제공되지 않습니다/);
   expect((await service.status(session.id)).blocker).toBeNull();
   expect((await finish(service,(await send(service,session.id,'계속')).runId)).state).toBe('succeeded');
  });

  it('refuses commands that change something during maintenance and keeps reading ones',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
   await service.pauseForOperator();
   expect(await answer(service,session.id,'/fast on')).toContain('정비 중');
   expect(await answer(service,session.id,'/clear')).toContain('정비 중');
   expect(await answer(service,session.id,'/usage')).toContain('컨텍스트');
   expect((await service.status()).config.fast).toBe(false);
   await service.resume();
  });

  it('refuses to clear a busy session, but takes a model on another connection for the run\'s next turn',async()=>{
   let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
   const model=scriptedModel(()=>({hold:gate,text:'done'})),service=await make(model),session=await service.createSession({});
   const other='0b6f2c9e-4d7a-4f1e-8c3b-2a9d5e7f1c40';
   const base=model.api.connections,baseModels=model.api.models;
   model.api.connections=async()=>({items:[...(await base()).items,{id:other,label:'Other',status:'configured',models:[{id:'other-model'}]}]});
   model.api.models=async id=>id===other?{items:[{...nativeSpec,id:'other-model'}]}:baseModels(id);
   const running=await send(service,session.id,'오래 걸리는 일');
   await new Promise(resolve=>setTimeout(resolve,150));
   expect(await answer(service,session.id,'/clear')).toContain('비울 수 없습니다');
   // Never refused for work in flight (native-model-switch.ts): stored now, the run takes it from its next model request.
   const switched=await answer(service,session.id,'/model other-model');
   expect(switched).toContain('다음 턴부터 other-model(으)로 바뀝니다');
   expect(switched).not.toContain('작업이 진행 중이라');
   expect((await service.getSession(session.id)).connectionId).toBe(other);
   // Another conversation is not held back by this one's work.
   const quiet=await service.createSession({});
   expect(await answer(service,quiet.id,'/model other-model')).toContain('바꿨습니다');
   release();
   expect((await finish(service,running.runId)).state).toBe('succeeded');
  });
 });

 it('refuses work until the owner enabled it with an available model',async()=>{
  const model=scriptedModel(()=>finalAnswer('hi')),service=await make(model,'bare_metal',false);
  const session=await service.createSession({});
  expect((await service.status()).blocker).toMatch(/꺼져 있습니다/);
  await expect(send(service,session.id,'안녕')).rejects.toMatchObject({code:'native_agent_blocked'});
  await expect(service.updateConfig({enabled:true,connectionId:null,model:null,restrictToWorkspace:false})).rejects.toMatchObject({status:422});
  await expect(service.updateConfig({enabled:true,connectionId,model:'no-such-model',restrictToWorkspace:false})).rejects.toMatchObject({status:422});
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  expect((await service.status()).blocker).toBeNull();
  expect(model.requests).toHaveLength(0);
 });

 it('runs a tool call through the real agent loop and journals every step in order',async()=>{
  const model=scriptedModel((request)=>toolResults(request).length?finalAnswer('완료: native-ok'):{tools:[{name:'exec',args:{command:'echo native-ok'}}]},[nativeSpec,nativeLightSpec]);
  const service=await make(model),session=await service.createSession({title:'첫 대화'});
  const accepted=await send(service,session.id,'echo 해줘');
  expect(accepted).toMatchObject({state:'queued',position:0});
  const result=await finish(service,accepted.runId);
  expect(result).toMatchObject({state:'succeeded',finalText:'완료: native-ok'});
  // The title a small model writes from the first message is recorded while the run works (at no fixed point); waiting for the background work keeps this list exact.
  await service.whenIdle();
  const detail=await service.detail(session.id);
  expect(detail.runs).toHaveLength(1);
  expect(detail.runs[0]).toMatchObject({role:'main',state:'succeeded',prompt:'echo 해줘',totalTokens:30,turns:2,model:nativeSpec.id});
  const types=detail.events.map(event=>event.type);
  // The title and the small model's reply that wrote it come at no fixed point.
  expect(types.filter(type=>type!=='session.titled'&&type!=='run.aux_reply')).toEqual(['run.queued','run.started','run.usage','tool.start','tool.result','message.delta','run.usage','message.final','run.finished']);
  expect(types.filter(type=>type==='session.titled')).toHaveLength(1);
  // Each model reply reports how full the conversation is (input plus output of that reply) against the model's window, and the totals so far.
  // `reply` says which model really answered that turn, and with how many tokens.
  const by=(turn:number)=>expect.objectContaining({model:nativeSpec.id,provider:'anthropic',turn,tokens:expect.objectContaining({input:10,output:5,total:15})});
  expect(detail.events.filter(event=>event.type==='run.usage').map(event=>event.payload)).toEqual([{contextTokens:15,contextWindow:200000,totalTokens:15,turns:1,reply:by(1)},{contextTokens:15,contextWindow:200000,totalTokens:30,turns:2,reply:by(2)}]);
  const aux=detail.events.filter(event=>event.type==='run.aux_reply').map(event=>event.payload);
  expect(aux.length).toBeGreaterThan(0);
  for(const payload of aux)expect(payload).toMatchObject({purpose:'title',reply:{model:nativeLightSpec.id}});
  expect(detail.events.map(event=>event.seq)).toEqual([...detail.events.map(event=>event.seq)].sort((a,b)=>a-b));
  expect(detail.lastSeq).toBe(detail.events.at(-1)!.seq);
  expect(detail.events.find(event=>event.type==='tool.start')!.payload).toMatchObject({name:'exec',input:{command:'echo native-ok'}});
  expect(detail.events.find(event=>event.type==='tool.result')!.payload).toMatchObject({name:'exec',isError:false,summary:expect.stringContaining('native-ok')});
  // Host-wide environment: the agent is told so and gets the delegation tools; the exec intent is audited before it ran.
  expect(systemPromptOf(model.requests[0]!)).toContain('whole machine');
  expect(toolNamesOf(model.requests[0]!)).toEqual(expect.arrayContaining(['exec','read_file','write_file','edit_file','list_dir','spawn_agent','wait_agent','list_agents','cancel_agent']));
  expect(toolNamesOf(model.requests[0]!)).not.toContain('browser');
  const audit=await f.db.sql`SELECT payload FROM events WHERE type='native_agent.exec'`;
  expect(audit).toHaveLength(1);
  expect(audit[0]!.payload).toMatchObject({command:'echo native-ok',scope:'host'});
 });

 it.each(['monitor','job','agent','hook','notice','schedule','restart','person'] as const)('tarsus-quiet: handles whole streamed sentinel for %s',async kind=>{
  const service=await make(scriptedModel(()=>({text:'  NO_REPLY \n',splitText:{at:5,wait:new Promise<void>(resolve=>setTimeout(resolve,kind==='monitor'?350:0))}}))),session=await service.createSession({});
  if(kind==='person')await send(service,session.id,'person message');
  else expect(await service.notifyConversation(session.id,'[AgentOS] fixture',{key:randomUUID(),wake:true,requester:{kind:'owner'},why:{kind}})).toBe('queued');
  await finish(service,(await service.detail(session.id)).runs[0]!.id);
  const detail=await service.detail(session.id);
  const quiet=!['schedule','person'].includes(kind);
  expect(detail.runs[0]).toMatchObject({state:'succeeded',finalText:quiet?'':null});
  expect(detail.events.filter(event=>['message.delta','message.interim','message.final'].includes(event.type))).toEqual([]);
  expect(detail.events.find(event=>event.type==='run.finished')?.payload.quiet).toBe(quiet?true:undefined);
 });

 it('tarsus-quiet: never shows the control word on the last line after other words, streamed or final',async()=>{
  const wait=()=>new Promise<void>(resolve=>setTimeout(resolve,400)),said='확인했습니다.',ending=said+'\n\nNO_REPLY';
  const replies=[{text:ending,splitText:{at:said.length+4,wait:wait()}},{text:ending+'\n',splitText:{at:said.length+1,wait:wait()}},{text:'표시는 NO_REPLY',splitText:{at:6,wait:wait()}},{text:'첫 줄\nNOTE 둘째 줄',splitText:{at:6,wait:wait()}}];
  const service=await make(scriptedModel((_request,call)=>replies[call]!));
  for(const text of [said,said,'표시는 NO_REPLY','첫 줄\nNOTE 둘째 줄']){
   const session=await service.createSession({});
   await service.notifyConversation(session.id,'[AgentOS] fixture',{key:randomUUID(),wake:true,requester:{kind:'owner'},why:{kind:'agent'}});
   await finish(service,(await service.detail(session.id)).runs[0]!.id);
   const {runs,events:all}=await service.detail(session.id);
   expect(runs[0]).toMatchObject({state:'succeeded',finalText:text});
   expect(all.filter(event=>event.type==='message.final').map(event=>event.payload.text)).toEqual([text]);
   expect(all.filter(event=>event.type==='message.delta').map(event=>event.payload.text).join('').trimEnd()).toBe(text);
  }
 });

 it.each(['job','restart'] as const)('tarsus-quiet: preserves an interim answer and does not hide a %s wake steered by a person',async kind=>{
  const gate=Promise.withResolvers<void>();
  const model=scriptedModel((request,call)=>call===0?{text:'이미 알린 결과',tools:[{name:'exec',args:{command:'echo ready'}}]}:call===2?{hold:gate.promise,text:'NO_REPLY'}:{text:'NO_REPLY'});
  const service=await make(model),first=await service.createSession({}),second=await service.createSession({});
  const wake=(id:string)=>service.notifyConversation(id,'[AgentOS] fixture',{key:randomUUID(),wake:true,requester:{kind:'owner'},why:{kind}});
  await wake(first.id);await finish(service,(await service.detail(first.id)).runs[0]!.id);
  expect((await service.detail(first.id)).runs[0]?.finalText).toBe('이미 알린 결과');
  expect((await events(service,first.id)).filter(event=>event.type==='message.final')).toEqual([]);
  await wake(second.id);
  await expect.poll(()=>model.requests.length).toBe(3);
  try{expect((await send(service,second.id,'새 사람 지시')).steered).toBe(true);}finally{gate.resolve();}
  await finish(service,(await service.detail(second.id)).runs[0]!.id);
  expect((await service.detail(second.id)).runs[0]).toMatchObject({state:'succeeded',quiet:false,finalText:null});
 });

 it.each([true,false])('tarsus-quiet: open todo items send a quiet end back only when nothing goes on (a job still runs: %s)',async working=>{
  const model=scriptedModel((_request,call)=>call===0?{tools:[{name:'todo_write',args:{todos:[{content:'검사 결과 기다리기',status:'in_progress'}]}},...working?[{name:'exec',args:{command:'sleep 5',background:true}}]:[]]}
   :call===2?{tools:[{name:'todo_write',args:{todos:[{content:'검사 결과 기다리기',status:'completed'}]}}]}:{text:'NO_REPLY'});
  const service=await make(model),session=await service.createSession({});
  await service.notifyConversation(session.id,'[AgentOS] fixture',{key:randomUUID(),wake:true,requester:{kind:'owner'},why:{kind:'monitor'}});
  await finish(service,(await service.detail(session.id)).runs[0]!.id);
  expect(model.requests).toHaveLength(working?2:4);
  expect((await service.detail(session.id)).runs[0]?.state).toBe('succeeded');
  if(!working)expect((await service.detail(session.id)).runs[0]?.finalText).toBe('');
 });

 it('lists each session with the state of its newest run and the start of its last message',async()=>{
  const model=scriptedModel(()=>finalAnswer('분석을 마쳤습니다. '+'가'.repeat(400))),service=await make(model);
  const empty=await service.createSession({title:'빈 세션'}),worked=await service.createSession({title:'작업 세션'});
  const accepted=await send(service,worked.id,'현재 상태를 분석해줘');
  await finish(service,accepted.runId);
  const items=(await service.listSessions()).items;
  expect(items.find(item=>item.id===empty.id)).toMatchObject({role:'main',parentSessionId:null,lastState:null,preview:''});
  const listed=items.find(item=>item.id===worked.id)!;
  expect(listed.lastState).toBe('succeeded');
  expect(listed.preview.startsWith('분석을 마쳤습니다.')).toBe(true);
  expect(listed.preview.length).toBe(200);
 });

 it('continues one conversation across messages and Control restarts without storing the system prompt',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok'));
  const first=await make(model),session=await first.createSession({});
  await finish(first,(await send(first,session.id,'첫 번째')).runId);
  await finish(first,(await send(first,session.id,'두 번째')).runId);
  expect(userTexts(model.requests[1]!)).toEqual(['첫 번째','두 번째']);
  await first.close();
  const second=await make(model);
  await finish(second,(await send(second,session.id,'세 번째')).runId);
  expect(userTexts(model.requests.at(-1)!)).toEqual(['첫 번째','두 번째','세 번째']);
  const stored=JSON.parse(await readFile(join(f.config.home,'native-agent/sessions',session.id+'.json'),'utf8')) as {role:string}[];
  expect(stored.every(message=>message.role!=='system')).toBe(true);
 });

 it('says so, instead of forgetting the conversation, when its transcript file is gone',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'첫 번째')).runId);
  await rm(join(f.config.home,'native-agent/sessions',session.id+'.json'));
  const calls=model.requests.length,lost=await finish(service,(await send(service,session.id,'두 번째')).runId);
  expect(lost.state).toBe('failed');
  expect(lost.errorMessage).toContain('새 대화를 시작하세요');
  expect((await service.detail(session.id)).runs.at(-1)).toMatchObject({state:'failed',errorCode:'resume_state_missing'});
  expect(model.requests).toHaveLength(calls);
  // A conversation that never answered has nothing to lose and starts normally.
  const fresh=await service.createSession({});
  expect((await finish(service,(await send(service,fresh.id,'처음')).runId)).state).toBe('succeeded');
 });

 it('treats a repeated request key as the same run and rejects a different message under it',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
  const one=await send(service,session.id,'같은 요청','key-1'),two=await send(service,session.id,'같은 요청','key-1');
  expect(two.runId).toBe(one.runId);
  await expect(send(service,session.id,'다른 요청','key-1')).rejects.toMatchObject({code:'idempotency_conflict'});
  await finish(service,one.runId);
  expect((await service.detail(session.id)).runs).toHaveLength(1);
  expect(model.requests).toHaveLength(1);
 });

 it('sends a message written while the agent works into that run, so it reads it before its next request',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request,call)=>call===0?{hold:gate,tools:[{name:'exec',args:{command:'echo working'}}]}:finalAnswer('읽은 지시: '+userTexts(request).join(' | ')));
  const service=await make(model),session=await service.createSession({});
  const first=await send(service,session.id,'처음 지시');
  for(let attempt=0;attempt<100&&!model.requests.length;attempt++)await new Promise(resolve=>setTimeout(resolve,20));
  const steered=await send(service,session.id,'중간 지시','steer-key');
  expect(steered).toMatchObject({runId:first.runId,state:'running',position:0});
  // The same key is the same message, however late; another text under it is refused.
  expect(await send(service,session.id,'중간 지시','steer-key')).toMatchObject({runId:first.runId});
  await expect(send(service,session.id,'다른 내용','steer-key')).rejects.toMatchObject({code:'idempotency_conflict'});
  release();
  const result=await finish(service,first.runId);
  expect(result.finalText).toBe('읽은 지시: 처음 지시 | 중간 지시');
  const detail=await service.detail(session.id);
  expect(detail.runs).toHaveLength(1);
  expect(detail.events.filter(event=>event.type==='run.steered').map(event=>event.payload.text)).toEqual(['중간 지시']);
  // The next message continues from a transcript that holds the steered one too.
  await finish(service,(await send(service,session.id,'다음')).runId);
  expect(userTexts(model.requests.at(-1)!)).toEqual(['처음 지시','중간 지시','다음']);
 });

 it('delivers a steer already being journaled when the final turn goes idle',async()=>{
  const firstRequest=Promise.withResolvers<void>(),finishTurn=Promise.withResolvers<void>(),steerAtJournal=Promise.withResolvers<void>(),writeSteer=Promise.withResolvers<void>();
  const model=scriptedModel((request,call)=>{
   if(call===0){firstRequest.resolve();return {hold:finishTurn.promise,text:'첫 답'};}
   return finalAnswer('읽음: '+userTexts(request).at(-1));
  });
  const service=await make(model),session=await service.createSession({});
  const internals=service as unknown as {emit:(run:unknown,type:string,payload:unknown)=>Promise<void>;active:Map<string,{agent:{waitForIdle:()=>Promise<void>}}>};
  const emit=internals.emit.bind(service),journal=vi.spyOn(internals,'emit').mockImplementation(async(run,type,payload)=>{
   if(type==='run.steered'){steerAtJournal.resolve();await writeSteer.promise;}
   await emit(run,type,payload);
  });
  try{
   const first=await send(service,session.id,'첫 지시');
   await firstRequest.promise;
   const agent=internals.active.get(first.runId)!.agent,idle=agent.waitForIdle.bind(agent);
   vi.spyOn(agent,'waitForIdle').mockImplementationOnce(async()=>{
    await idle();
    // Let Control reach its final queue check before the blocked journal write can finish.
    setImmediate(writeSteer.resolve);
   });
   const second=send(service,session.id,'끝나는 순간의 지시','late-steer');
   await steerAtJournal.promise;
   finishTurn.resolve();
   expect(await second).toMatchObject({runId:first.runId,steered:true});
   expect(await finish(service,first.runId)).toMatchObject({state:'succeeded',finalText:'읽음: 끝나는 순간의 지시'});
   expect((await service.detail(session.id)).runs).toHaveLength(1);
  }finally{finishTurn.resolve();writeSteer.resolve();journal.mockRestore();}
 });

 it('queues messages in order, and past the bound merges into the newest queued run, only while no run of the conversation can take them',async()=>{
  // Exercise the same queue transitions with small, explicitly configured limits.
  const concurrentMainRuns=2,queuedLimit=3;
  const gate=Promise.withResolvers<void>(),ready=Promise.withResolvers<void>(),holding=new Set<string>();
  const model=scriptedModel(request=>{
   const message=userTexts(request).at(-1)!;
   if(!/^s\d+$/.test(message))return finalAnswer(message+' done');
   holding.add(message);if(holding.size===concurrentMainRuns)ready.resolve();
   return {hold:gate.promise,text:'held'};
  });
  await f.store.set(agentLimitsFile,JSON.stringify({concurrentMainRuns}));
  const service=await make(model);
  expect((await service.reloadLimits()).concurrentMainRuns).toBe(concurrentMainRuns);
  await service.setQueueLimit(queuedLimit);
  const three=await service.createSession({}),queued=[];
  try{
   // Both slots are occupied before we exercise queueing or overflow.
   for(let index=0;index<concurrentMainRuns;index++)await send(service,(await service.createSession({})).id,'s'+index);
   await ready.promise;
   for(let index=0;index<1+queuedLimit;index++)queued.push(await send(service,three.id,'later '+index));
   expect(queued.map(item=>item.state)).toEqual(Array(queued.length).fill('queued'));
   expect(queued.at(-1)).toMatchObject({position:queuedLimit});
   // The queue is full: the next message joins the newest queued run instead of being refused.
   expect(await send(service,three.id,'one too many')).toMatchObject({runId:queued.at(-1)!.runId,state:'queued',merged:true});
  }finally{gate.resolve();}
  for(const item of queued.slice(0,-1))expect((await finish(service,item.runId)).finalText).toMatch(/^later \d+ done$/);
  expect((await finish(service,queued.at(-1)!.runId)).finalText).toMatch(/^later \d+\n\n---\n.+\none too many done$/);
  const order=(await service.detail(three.id)).events.filter(event=>event.type==='run.started').map(event=>event.runId);
  expect(order).toEqual(queued.map(item=>item.runId));
 });

 it('cancels a running command and its process, and a queued run without starting it',async()=>{
  await f.store.set('native-blocking-guard.txt','off'); // The cancellation fixture needs an actual sleeping process.
  const marker='61.'+Math.floor(Math.random()*900000+100000);
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request)=>userTexts(request).at(-1)==='sleep'?{tools:[{name:'exec',args:{command:'sleep '+marker}}]}:userTexts(request).at(-1)==='hold'?{hold:gate,text:'held'}:finalAnswer('never'));
  const service=await make(model),session=await service.createSession({}),third=await service.createSession({});
  const running=await send(service,session.id,'sleep');
  // The other slots are held by conversations that wait, so the third conversation's message has to queue.
  for(let index=1;index<nativeLimits.maxConcurrentMainRuns;index++)await send(service,(await service.createSession({})).id,'hold');
  const queued=await send(service,third.id,'queued');
  expect(queued.state).toBe('queued');
  for(let attempt=0;attempt<100&&!(await events(service,session.id)).some(event=>event.type==='tool.start');attempt++)await new Promise(resolve=>setTimeout(resolve,50));
  for(let attempt=0;attempt<100&&!pgrepFinds('sleep '+marker);attempt++)await new Promise(resolve=>setTimeout(resolve,50));
  expect(pgrepFinds('sleep '+marker)).toBe(true);
  expect(await service.cancel(queued.runId)).toMatchObject({state:'cancelled'});
  expect(await service.cancel(running.runId)).toMatchObject({state:'cancelled'});
  await new Promise(resolve=>setTimeout(resolve,500));
  expect(pgrepFinds('sleep '+marker)).toBe(false);
  expect((await service.detail(session.id)).events.filter(event=>event.type==='run.finished').map(event=>event.payload.state)).toEqual(['cancelled']);
  expect((await service.detail(third.id)).events.filter(event=>event.type==='run.finished').map(event=>event.payload.state)).toEqual(['cancelled']);
  release();
  expect(model.requests.some(request=>userTexts(request).includes('queued'))).toBe(false);
 },30_000);

 it('delegates to a coding child with its own run, no spawn right and a result the parent collects',async()=>{
  const model=scriptedModel((request)=>{
   const results=toolResults(request);
   if(systemPromptOf(request).includes('coding agent started by AgentOS Agent')){
    return results.length?finalAnswer('child result: wrote hello.txt'):{tools:[{name:'write_file',args:{path:'hello.txt',content:'hello from child'}}]};
   }
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',task:'create hello.txt'}}]};
   const spawned=results.find(item=>item.name==='spawn_agent'),waited=results.find(item=>item.name==='wait_agent');
   if(!waited)return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned!.text)![1]}}]};
   return finalAnswer('parent saw: '+waited.text);
  },[nativeSpec,nativeLightSpec]);
  const service=await make(model),session=await service.createSession({});
  const live:NativeEvent[]=[];
  const unsubscribe=service.subscribe(session.id,event=>live.push(event));
  const accepted=await send(service,session.id,'파일 만들어줘');
  const result=await finish(service,accepted.runId);
  unsubscribe();
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('child result: wrote hello.txt');
  expect(await readFile(join(workspace,'hello.txt'),'utf8')).toBe('hello from child');
  const detail=await service.detail(session.id),child=detail.runs.find(run=>run.role==='coding')!;
  expect(child).toMatchObject({parentRunId:accepted.runId,state:'succeeded',finalText:'child result: wrote hello.txt'});
  const childEvents=detail.events.filter(event=>event.runId===child.id);
  expect(childEvents.every(event=>event.parentRunId===accepted.runId&&event.role==='coding')).toBe(true);
  expect(childEvents.map(event=>event.type)).toEqual(expect.arrayContaining(['run.started','tool.start','tool.result','message.final','run.finished']));
  const childRequest=model.requests.find(request=>systemPromptOf(request).includes('coding agent started by'))!;
  expect(toolNamesOf(childRequest)).not.toContain('spawn_agent');
  // Nobody answers a child: only the main agent can ask the owner a question.
  expect(toolNamesOf(childRequest)).not.toContain('ask_user');
  expect(toolNamesOf(model.requests[0]!)).toContain('ask_user');
  expect(toolNamesOf(childRequest)).toEqual(expect.arrayContaining(['exec','write_file']));
  // The child is recorded in a sub-session of the conversation; the main session's view still carries its steps.
  const sub=(await service.listSessions()).items.find(item=>item.parentSessionId===session.id)!;
  // Its title is the small model's (from the task, then from the answer); 'create hello.txt' was only its title until then.
  expect(sub).toMatchObject({id:child.sessionId,role:'coding',channel:'console',lastState:'succeeded'});
  await service.whenIdle();
  expect((await service.getSession(sub.id)).title).toBe('자동 제목');
  expect(child.sessionId).not.toBe(session.id);
  expect(childEvents.every(event=>event.sessionId===sub.id)).toBe(true);
  expect(live.filter(event=>event.runId===child.id).map(event=>event.type)).toEqual(expect.arrayContaining(['run.started','run.finished']));
  const own=await service.detail(sub.id);
  expect(own.session.parentSessionId).toBe(session.id);
  expect(own.runs.map(run=>run.id)).toEqual([child.id]);
  expect(own.lastSeq).toBeLessThanOrEqual(detail.lastSeq);
  expect(detail.lastSeq).toBe(Math.max(...detail.events.map(event=>event.seq)));
  expect((await service.eventsAfter(session.id,0)).some(event=>event.runId===child.id)).toBe(true);
  await expect(send(service,sub.id,'직접 지시')).rejects.toMatchObject({code:'subsession_read_only',status:409});
 });

 it('waits in the run for the answer to a question (wait:true too) and returns it as the call\'s result',async()=>{
  const question={question:'어떤 순서로 진행할까요?',kind:'single',options:[{label:'git init부터',description:'첫 커밋을 남깁니다'},{label:'테스트부터'}],allowOther:true,wait:true};
  const model=scriptedModel(request=>toolResults(request).length?finalAnswer('알겠습니다: '+toolResults(request).at(-1)!.text):{text:'몇 가지만 정할게요.',tools:[{name:'ask_user',args:question}]});
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'이 agent os 분석해줘');
  for(let i=0;i<400&&!service.questions.open(session.id).length;i++)await new Promise(resolve=>setTimeout(resolve,25));
  expect(service.questions.open(session.id)).toHaveLength(1);
  // The run waits in the call: no further model call until the answer comes.
  expect(model.requests).toHaveLength(1);
  const answer=await send(service,session.id,'질문: 어떤 순서로 진행할까요?\n답변: 테스트부터');
  expect(answer).toMatchObject({runId:accepted.runId,steered:true});
  const answered=await finish(service,accepted.runId);
  expect(answered).toMatchObject({state:'succeeded',question:null,ask:null});
  expect(answered.finalText).toContain('알겠습니다: Question q-');
  expect(answered.finalText).toContain('답변: 테스트부터');
  const start=(await events(service,session.id)).find(event=>event.type==='tool.start')!;
  expect(start.payload).toMatchObject({name:'ask_user',input:question});
  // The answer is the ask_user tool result of the same conversation, so the provider gets a well-formed replay.
  const replay=JSON.stringify(model.requests[1]!.context);
  expect(replay).toContain('"toolName":"ask_user"');
  expect(replay.indexOf('"toolName":"ask_user"')).toBeLessThan(replay.indexOf('답변: 테스트부터'));
  expect((await service.detail(session.id)).runs).toHaveLength(1);
 });


 it('asks while a child is still running: the question is not refused and the child goes on',async()=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(request=>{
   if(systemPromptOf(request).includes('task agent started by'))return {hold:held,text:'child done'};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'오래 걸리는 조사'}}]};
   if(results.length===1)return {tools:[{name:'ask_user',args:{question:'계속할까요?',kind:'text',wait:true}}]};
   if(results.length===2)return {tools:[{name:'wait_agent',args:{runId:/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(results[0]!.text)![0],timeoutMs:20000}}]};
   return finalAnswer('기다린 뒤 끝냈습니다');
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'조사해줘');
  for(let i=0;i<400&&!service.questions.open(session.id).length;i++)await new Promise(resolve=>setTimeout(resolve,25));
  expect((await service.detail(session.id)).runs.find(run=>run.role==='task')?.state).toBe('running');
  await send(service,session.id,'질문: 계속할까요?\n답변: 네');
  release();
  const result=await finish(service,accepted.runId);
  expect(result).toMatchObject({state:'succeeded',question:null,finalText:'기다린 뒤 끝냈습니다'});
  const asked=(await events(service,session.id)).find(event=>event.type==='tool.result'&&event.payload.name==='ask_user')!;
  expect(asked.payload).toMatchObject({isError:false,summary:expect.stringContaining('답변: 네')});
  expect((await service.detail(session.id)).runs.find(run=>run.role==='task')?.state).toBe('succeeded');
 });

 it('sends the agent back to its todo list when it stops with items open, and ends once they are done',async()=>{
  const list=(statuses:string[])=>({todos:['저장소 확인','테스트 실행','결과 정리'].map((content,index)=>({content,status:statuses[index]}))});
  const model=scriptedModel((request,call)=>{
   if(call===0)return {tools:[{name:'todo_write',args:list(['completed','in_progress','pending'])}]};
   if(call===1)return finalAnswer('일단 여기까지 했습니다');
   // One existing item changes per call: two items take two calls.
   if(call===2)return {tools:[{name:'todo_write',args:list(['completed','completed','pending'])},{name:'todo_write',args:list(['completed','completed','completed'])}]};
   return finalAnswer('세 가지 모두 마쳤습니다');
  });
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'점검해줘')).runId);
  expect(result).toMatchObject({state:'succeeded',finalText:'세 가지 모두 마쳤습니다'});
  expect(model.requests).toHaveLength(4);
  const reminder=userTexts(model.requests[2]!).at(-1)!;
  expect(reminder).toContain('[AgentOS] Your todo list still has open items');
  expect(reminder).toContain('- [in_progress] 테스트 실행');
  expect(reminder).not.toContain('저장소 확인');
  // The person has read the first answer: the reminder must not ask for the same report again (owner, 2026-12-26).
  expect(reminder).toContain('do not repeat or rephrase it');expect(reminder).not.toContain('complete final answer');
  const start=(await events(service,session.id)).find(event=>event.type==='tool.start'&&event.payload.name==='todo_write')!;
  expect(start.payload).toMatchObject({input:list(['completed','in_progress','pending'])});
  expect(toolNamesOf(model.requests[0]!)).toContain('todo_write');
 });

 it('asks for the complete answer again where only the last message is delivered (an automation)',async()=>{
  const model=scriptedModel((request,call)=>call===0?{tools:[{name:'todo_write',args:{todos:[{content:'정리',status:'in_progress'}]}}]}:finalAnswer('보고 '+call));
  const service=await make(model),session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'점검',idempotencyKey:'auto-1'},{kind:'automation',id:'a1'});
  await finish(service,accepted.runId);
  const reminder=model.requests.flatMap(request=>userTexts(request)).find(text=>text.includes('todo list still has open'))!;
  expect(reminder).toContain('complete final answer');expect(reminder).not.toContain('do not repeat');
 });

 it('does not send the agent back to its list while a background job it waits for still runs',async()=>{
  const model=scriptedModel((request,call)=>call===0?{tools:[{name:'todo_write',args:{todos:[{content:'결과 확인',status:'in_progress',waitingOn:'work'}]}},{name:'exec',args:{command:'sleep 5; echo ok',background:true}}]}
   :finalAnswer('기다리는 중'));
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'해줘')).runId);
  expect(result.finalText).toMatch(/^기다리는 중/);
  expect(model.requests.flatMap(request=>userTexts(request)).some(text=>text.includes('todo list still has open'))).toBe(false);
 });

 it('goes back three times without progress and refuses a list with two items in progress',async()=>{
  const model=scriptedModel((request,call)=>call===0?{tools:[{name:'todo_write',args:{todos:[{content:'a',status:'in_progress'},{content:'b',status:'in_progress'}]}}]}
   :call===1?{tools:[{name:'todo_write',args:{todos:[{content:'a',status:'in_progress'}]}}]}:finalAnswer('못 끝냈습니다'));
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'해줘')).runId);
  expect(result.state).toBe('succeeded');expect(result.finalText).toMatch(/^못 끝냈습니다\n\n\(할 일 1개가 남았습니다.*: a\)$/);
  // One refused list, one saved list, then the stop (with the saved list as progress) and three continuations.
  expect(model.requests).toHaveLength(6);
  const results=(await events(service,session.id)).filter(event=>event.type==='tool.result').map(event=>event.payload);
  expect(results[0]).toMatchObject({name:'todo_write',isError:true});
  expect(results[1]).toMatchObject({name:'todo_write',isError:false,summary:expect.stringContaining('[in_progress] a')});
 });

 it('asks beside other tool calls: they run, and the question waits for its own answer',async()=>{
  const model=scriptedModel(request=>toolResults(request).length?finalAnswer('결과 '+toolResults(request).length+'개'):{tools:[{name:'exec',args:{command:'echo side'}},{name:'ask_user',args:{question:'계속할까요?',kind:'text',wait:true}}]});
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'해줘');
  for(let i=0;i<400&&!service.questions.open(session.id).length;i++)await new Promise(resolve=>setTimeout(resolve,25));
  await send(service,session.id,'질문: 계속할까요?\n답변: 네');
  const result=await finish(service,accepted.runId);
  expect(result).toMatchObject({state:'succeeded',finalText:'결과 2개'});
  expect(model.requests).toHaveLength(2);
  const results=(await events(service,session.id)).filter(event=>event.type==='tool.result').map(event=>event.payload);
  expect(results).toEqual(expect.arrayContaining([expect.objectContaining({name:'exec'}),expect.objectContaining({name:'ask_user',isError:false,summary:expect.stringContaining('답변: 네')})]));
 });

 it('with detachment off, ends a child with its parent and caps children per run',async()=>{
  await f.store.set('native-detached-children.json','off');
  const childrenPerRun=3;
  await f.store.set(agentLimitsFile,JSON.stringify({childrenPerRun}));
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request)=>{
   if(systemPromptOf(request).includes('task agent started by AgentOS Agent'))return {hold:gate,text:'late'};
   const results=toolResults(request);
   if(results.length<childrenPerRun+1)return {tools:[{name:'spawn_agent',args:{role:'task',task:'sit '+results.length}}]};
   return finalAnswer('ended without waiting: '+results.at(-1)!.text);
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'자식을 여러 개 만들어');
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  const children=(await service.detail(session.id)).runs.filter(run=>run.role==='task');
  expect(children).toHaveLength(childrenPerRun);
  expect(children.every(run=>run.state==='cancelled')).toBe(true);
  expect(result.finalText).toContain('최대 '+childrenPerRun+'개');
  release();
 });

 it('marks runs a restart left behind as interrupted and never replays them',async()=>{
  const model=scriptedModel(()=>finalAnswer('never')),service=await make(model),session=await service.createSession({});
  const running=randomUUID(),queued=randomUUID(),hash='a'.repeat(64);
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,started_at) VALUES(${running},${session.id},'main','lost',${hash},'running',${new Date().toISOString()})`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${queued},${session.id},'main','waiting',${hash},'queued')`;
  const restarted=await make(model);
  const detail=await restarted.detail(session.id);
  expect(detail.runs.map(run=>[run.id,run.state,run.errorCode])).toEqual(expect.arrayContaining([[running,'interrupted','restart_interrupted'],[queued,'interrupted','restart_interrupted']]));
  expect(detail.events.filter(event=>event.type==='run.finished')).toHaveLength(2);
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(model.requests).toHaveLength(0);
  expect((await restarted.completion(running)).state).toBe('interrupted');
 });

 it('stops active work at once when the owner switches the agent off or lowers its reach',async()=>{
  await f.store.set('native-blocking-guard.txt','off'); // Exercise interruption of a running command, not the delay guard.
  const model=scriptedModel(()=>({tools:[{name:'exec',args:{command:'sleep 60'}}]})),service=await make(model),session=await service.createSession({});
  const first=await send(service,session.id,'오래 걸리는 일');
  for(let attempt=0;attempt<100&&!(await events(service,session.id)).some(event=>event.type==='tool.start');attempt++)await new Promise(resolve=>setTimeout(resolve,50));
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
  expect((await finish(service,first.runId)).state).toBe('cancelled');
  expect((await service.status()).environment).toMatchObject({scope:'workspace',restrictedByOwner:true});
  const second=await send(service,session.id,'또 오래 걸리는 일');
  for(let attempt=0;attempt<100&&(await events(service,session.id)).filter(event=>event.type==='tool.start').length<2;attempt++)await new Promise(resolve=>setTimeout(resolve,50));
  await service.updateConfig({enabled:false,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
  expect((await finish(service,second.runId)).state).toBe('cancelled');
  await expect(send(service,session.id,'꺼진 뒤')).rejects.toMatchObject({code:'native_agent_blocked'});
 },30_000);

 it('keeps a container install inside its workspace and tells the model so',async()=>{
  await writeFile(join(f.root,'outside.txt'),'OUTSIDE');
  const model=scriptedModel((request)=>toolResults(request).length?finalAnswer('blocked'):{tools:[{name:'read_file',args:{path:join(f.root,'outside.txt')}}]});
  const service=await make(model,'container'),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'읽어줘')).runId);
  expect(result.state).toBe('succeeded');
  const tool=(await events(service,session.id)).find(event=>event.type==='tool.result')!;
  expect(tool.payload).toMatchObject({isError:true,summary:expect.stringContaining('outside the agent workspace')});
  expect(JSON.stringify(await events(service,session.id))).not.toContain('OUTSIDE');
  expect(systemPromptOf(model.requests[0]!)).toContain('isolated environment');
  expect((await service.status()).environment).toMatchObject({kind:'container',scope:'workspace'});
 });

 it('holds new work during maintenance and resumes it afterwards',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
  await service.pauseForOperator();
  await expect(send(service,session.id,'정비 중')).rejects.toMatchObject({code:'native_agent_blocked'});
  await service.resume();
  expect((await finish(service,(await send(service,session.id,'정비 끝')).runId)).state).toBe('succeeded');
 });

 it('binds an external channel to one session per channel id and refuses unknown runs',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model);
  const one=await service.submitExternal({channel:'discord',externalRef:'111111',title:'DM',message:'a',idempotencyKey:'discord:1'});
  const again=await service.submitExternal({channel:'discord',externalRef:'111111',title:'DM',message:'b',idempotencyKey:'discord:2'});
  const other=await service.submitExternal({channel:'discord',externalRef:'222222',title:'채널',message:'c',idempotencyKey:'discord:3'});
  await Promise.all([finish(service,one.runId),finish(service,again.runId),finish(service,other.runId)]);
  const sessions=(await service.listSessions()).items.filter(item=>item.channel==='discord');
  expect(sessions.map(item=>item.externalRef).sort()).toEqual(['111111','222222']);
  const shared=await f.db.sql`SELECT session_id FROM native_runs WHERE id IN (${one.runId},${again.runId})`;
  expect(new Set(shared.map(row=>row.session_id)).size).toBe(1);
  await expect(service.completion(randomUUID())).rejects.toBeInstanceOf(AppError);
  const aborted=new AbortController();aborted.abort(new Error('stop waiting'));
  await expect(service.completion(one.runId,aborted.signal)).rejects.toThrow('stop waiting');
 });

 it('lists at most the newest 20 sub-sessions of a main session',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),main=await service.createSession({title:'채널'});
  for(let index=0;index<22;index++)await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id,updated_at) VALUES(${randomUUID()},${'sub '+index},'console',${main.id},${new Date(Date.UTC(2026,0,1,0,index)).toISOString()})`;
  const subs=(await service.listSessions()).items.filter(item=>item.parentSessionId===main.id);
  expect(subs).toHaveLength(20);
  expect(subs.map(item=>item.title)).not.toContain('sub 0');
  expect(subs.every(item=>item.role==='task'&&item.lastState===null)).toBe(true);
 });
 it('continues a conversation whose earlier tool turns carried signed reasoning, keeping what the agent said',async()=>{
  const model=scriptedModel(()=>finalAnswer('ok')),service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'첫 번째')).runId);
  const file=join(f.config.home,'native-agent/sessions',session.id+'.json'),at=Date.now(),usage={input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
  const assistant=(content:unknown[],stopReason:string)=>({role:'assistant',api:nativeSpec.api,provider:nativeSpec.provider,model:nativeSpec.id,usage,stopReason,timestamp:at,requiresProviderReasoning:true,content});
  // What a Claude run with extended thinking leaves on disk: thought text is gone, the flag says its signature was not kept.
  await writeFile(file,JSON.stringify([
   {role:'user',content:'폴더 크기 알려줘',timestamp:at},
   assistant([{type:'text',text:'확인해 볼게요'},{type:'toolCall',id:'call-1',name:'exec',arguments:{command:'du -sh ~'}}],'toolUse'),
   {role:'toolResult',toolCallId:'call-1',toolName:'exec',content:[{type:'text',text:'40G'}],isError:false,timestamp:at},
   assistant([{type:'text',text:'홈은 40G입니다.'}],'stop'),
  ]));
  const calls=model.requests.length,result=await finish(service,(await send(service,session.id,'더 자세히')).runId);
  expect(result.state).toBe('succeeded');
  const sent=(model.requests[calls]!.context as {messages:{role:string;content:unknown}[]}).messages.filter(message=>message.role!=='system');
  expect(sent.map(message=>message.role)).toEqual(['user','assistant','assistant','user']);
  expect(JSON.stringify(sent)).toContain('홈은 40G입니다.');
  expect(JSON.stringify(sent)).not.toContain('toolCall');
  expect(JSON.stringify(sent)).not.toContain('40G\"');
 });
 it('drops a signed-reasoning turn that only called tools, with the results of those calls',()=>{
  const stored=[
   {role:'user' as const,content:'지시'},
   {role:'assistant' as const,requiresProviderReasoning:true,content:[{type:'toolCall',id:'a'}]},
   {role:'toolResult' as const,toolCallId:'a',content:[{type:'text'}]},
   {role:'assistant' as const,content:[{type:'toolCall',id:'b'}]},
   {role:'toolResult' as const,toolCallId:'b',content:[{type:'text'}]},
  ];
  expect(withoutSignedReasoning(stored).map(message=>message.role)).toEqual(['user','assistant','toolResult']);
 });

 describe('context compaction',()=>{
  // A 20 000-token window: compaction starts above 9 000 tokens and keeps about 4 000.
  const small={...nativeSpec,contextWindow:20000},big='가'.repeat(12000);
  const isSummary=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You compress');
  const longConversation=async(decide:(request:ModelStreamRequest,call:number)=>Turn)=>{
   const model=scriptedModel(decide,[small]),service=await make(model),session=await service.createSession({});
   const first=await finish(service,(await send(service,session.id,big)).runId);
   const second=await finish(service,(await send(service,session.id,'그다음 할 일을 알려줘')).runId);
   return {model,service,session,first,second};
  };

  it('replaces the older conversation with a summary once the context passes its share of the window, and leaves the tools and instructions alone',async()=>{
   const {model,service,session,first,second}=await longConversation(request=>isSummary(request)?{text:'요약: 사용자가 긴 자료를 보냈고 에이전트가 답했다.',input:2000}:{text:'답변',input:12000});
   expect(first.state).toBe('succeeded');expect(second).toMatchObject({state:'succeeded',finalText:'답변'});
   const [firstRequest,summaryRequest,secondRequest]=model.requests;
   // The summarizing request carries the old conversation as text and no tools; the agent's own request is untouched by it.
   expect(model.requests).toHaveLength(3);
   expect(toolNamesOf(summaryRequest!)).toEqual([]);
   expect(userTexts(summaryRequest!).join('')).toContain(big.slice(0,100));
   // The agent's request starts from the summary and the newest message; the old conversation is gone, the standing parts are the same.
   expect(userTexts(secondRequest!)).toHaveLength(2);
   expect(userTexts(secondRequest!)[0]).toMatch(/^\[AgentOS 컨텍스트 요약\][\s\S]*요약: 사용자가 긴 자료를 보냈고/);
   expect(userTexts(secondRequest!)[1]).toBe('그다음 할 일을 알려줘');
   expect(userTexts(secondRequest!).join('')).not.toContain(big.slice(0,100));
   expect(systemPromptOf(secondRequest!)).toBe(systemPromptOf(firstRequest!));
   expect(toolNamesOf(secondRequest!)).toEqual(toolNamesOf(firstRequest!));
   const compacted=(await events(service,session.id)).filter(event=>event.type==='run.compacted');
   expect(compacted).toHaveLength(1);
   expect(compacted[0]!.payload).toMatchObject({summarizedMessages:1,contextWindow:20000});
   expect(Number(compacted[0]!.payload.contextAfter)).toBeLessThan(Number(compacted[0]!.payload.contextBefore));
   // The summary call is counted in the run's tokens.
   expect((await service.detail(session.id)).runs.at(-1)!.totalTokens).toBe(12005+2005);
  });

  it('keeps the summary for later runs of the conversation instead of the old messages',async()=>{
   const {model,service,session}=await longConversation((request,call)=>isSummary(request)?{text:'요약본',input:2000}:{text:'답변',input:call===0?12000:3000});
   await finish(service,(await send(service,session.id,'세 번째 요청')).runId);
   // Both the summary and the later turns are there; nothing triggers another summary while the context is small.
   const last=model.requests.at(-1)!;
   expect(model.requests.filter(isSummary)).toHaveLength(1);
   expect(userTexts(last).join('\n')).toMatch(/요약본[\s\S]*그다음 할 일을 알려줘[\s\S]*세 번째 요청/);
   expect(userTexts(last).join('\n')).not.toContain(big.slice(0,100));
  });

  it('keeps an excerpt in a local digest when the summary fails, and cools down across turns',async()=>{
   const model=scriptedModel(request=>isSummary(request)?{fail:{message:'down',code:'x'}}:{text:'답변',input:12000},[small]),service=await make(model),session=await service.createSession({});
   await finish(service,(await send(service,session.id,big)).runId);
   const second=await finish(service,(await send(service,session.id,'이어서')).runId);
   expect(second).toMatchObject({state:'succeeded',finalText:'답변'});
   expect(model.requests.filter(isSummary)).toHaveLength(1);
   expect(userTexts(model.requests.at(-1)!).join('')).toContain(big.slice(0,100));
   const journal=await events(service,session.id);
   expect(journal.filter(event=>event.type==='run.compaction_failed')).toHaveLength(1);
   expect(journal.filter(event=>event.type==='run.compacted').map(event=>event.payload)).toEqual([
    expect.objectContaining({trigger:'auto',method:'local'}),
   ]);
   expect((await finish(service,(await send(service,session.id,'한 번 더')).runId)).state).toBe('succeeded');
   expect(model.requests.filter(isSummary)).toHaveLength(1);
  });

  it('compacts in the middle of a run without separating a tool call from its result',async()=>{
   const model=scriptedModel((request,call)=>{
    if(isSummary(request))return {text:'요약: 긴 자료를 받았다.',input:1000};
    const results=toolResults(request).length;
    return results<2?{tools:[{name:'exec',args:{command:'echo step-'+results}}],input:results?12000:2000}:{text:'끝: '+toolResults(request).map(result=>result.text.trim()).join(','),input:3000};
   },[small]),service=await make(model),session=await service.createSession({});
   const result=await finish(service,(await send(service,session.id,big)).runId);
   expect(result).toMatchObject({state:'succeeded',finalText:expect.stringContaining('step-0')});
   expect(model.requests.filter(isSummary)).toHaveLength(1);
   // The request after the summary keeps both tool calls with their results; only the owner's long message became the summary.
   const after=model.requests.at(-1)!,roles=(after.context as {messages:{role:string}[]}).messages.map(message=>message.role);
   expect(roles).toEqual(['user','assistant','toolResult','assistant','toolResult']);
   expect(toolResults(after)).toHaveLength(2);
   expect(userTexts(after).join('')).toContain('요약: 긴 자료를 받았다.');
   expect(userTexts(after).join('')).not.toContain(big.slice(0,100));
   // The saved conversation is the compacted one, so the next message starts from it.
   await finish(service,(await send(service,session.id,'다음')).runId);
   expect(userTexts(model.requests.at(-1)!).join('')).toContain('요약: 긴 자료를 받았다.');
   expect(userTexts(model.requests.at(-1)!).join('')).not.toContain(big.slice(0,100));
  });

  it('never drops old messages for their size: a long conversation on a large window is kept whole until compaction is due',async()=>{
   const large={...nativeSpec,contextWindow:1_000_000},model=scriptedModel(()=>({text:'답변',input:5000}),[large]),service=await make(model),session=await service.createSession({});
   // About 1.8 MB of conversation in all, far above any fixed byte cap, yet only a few percent of a million-token window.
   for(let index=0;index<20;index++)await finish(service,(await send(service,session.id,'기록-'+index+' '+'가'.repeat(30000))).runId);
   await finish(service,(await send(service,session.id,'마지막')).runId);
   const texts=userTexts(model.requests.at(-1)!);
   expect(texts).toHaveLength(21);
   expect(texts[0]).toMatch(/^기록-0 /);
   expect(model.requests.filter(isSummary)).toHaveLength(0);
  });

  it('does nothing while the context stays below its share of the window',async()=>{
   const {model}=await longConversation(()=>({text:'답변',input:8000}));
   expect(model.requests.filter(isSummary)).toHaveLength(0);
  });
 });

 describe('conversation titles',()=>{
  const haiku={...nativeLightSpec,cost:{input:1,output:5,cacheRead:0,cacheWrite:0}};
  it('titles a conversation with the small model of its connection from its first message, then checks it every second run',async()=>{
   const model=scriptedModel(()=>finalAnswer('답'),[nativeSpec,haiku]),service=await make(model),session=await service.createSession({title:'처음 지시의 앞부분'});
   await finish(service,(await send(service,session.id,'긴 지시')).runId);await service.whenIdle();
   expect(await service.getSession(session.id)).toMatchObject({title:'자동 제목'});
   expect((await events(service,session.id)).filter(event=>event.type==='session.titled').map(event=>event.payload.title)).toEqual(['자동 제목']);
   // The titling model was asked for what the first message said (then, after the answer, whether the title still fits), and it was the small one.
   expect(model.titleModels).toEqual([haiku.id,haiku.id]);
   expect(JSON.stringify(model.titleRequests[0])).toContain('긴 지시');
   expect(JSON.stringify(model.titleRequests[1])).toContain('KEEP');
   for(let index=0;index<5;index++)await finish(service,(await send(service,session.id,'다음 '+index)).runId);
   await service.whenIdle();
   // Runs 3 and 5 are checked (every second run); the same title is kept, so no new event.
   expect(model.titleModels).toHaveLength(4);
   expect((await events(service,session.id)).filter(event=>event.type==='session.titled')).toHaveLength(1);
   // The title never enters what the agent itself is sent.
   expect(model.requests.every(request=>!userTexts(request).join('').includes('You write the title'))).toBe(true);
  });
  it('titles it again from the summary each time the context is compacted',async()=>{
   const small={...nativeSpec,contextWindow:20000};
   const model=scriptedModel(request=>systemPromptOf(request).startsWith('You compress')?{text:'요약: 배포 스크립트를 고치는 중',input:2000}:{text:'답변',input:12000},[small,{...haiku,contextWindow:20000}]);
   const service=await make(model),session=await service.createSession({});
   await finish(service,(await send(service,session.id,'가'.repeat(12000))).runId);await service.whenIdle();
   // From the first message, then the check after the first answer.
   expect(model.titleModels).toHaveLength(2);
   await finish(service,(await send(service,session.id,'그다음 할 일을 알려줘')).runId);await service.whenIdle();
   expect((await events(service,session.id)).some(event=>event.type==='run.compacted')).toBe(true);
   // The second run is checked although it is not every second one, because the context was compacted.
   expect(model.titleModels).toHaveLength(3);
   expect(JSON.stringify(model.titleRequests[2])).toContain('배포 스크립트를 고치는 중');
  });
  it('titles a Discord conversation the same way',async()=>{
   const model=scriptedModel(()=>finalAnswer('답'),[nativeSpec,haiku]),service=await make(model);
   const accepted=await service.submitExternal({channel:'discord',externalRef:'chan-1',title:'디스코드 채널',message:'안녕',idempotencyKey:'d1'});
   await finish(service,accepted.runId);await service.whenIdle();
   expect(model.titleModels).toEqual([haiku.id,haiku.id]);
   expect((await service.listSessions()).items[0]).toMatchObject({title:'자동 제목'});
  });
 });

 describe('long-term memory (Agent Vault)',()=>{
  class Memory implements NativeMemory {
   notes:MemoryNote[]=[{title:'소유자 선호',content:'답변은 한국어로 짧게',kind:'knowledge',date:'2026-12-01'}];
   saved:{title:string;content:string}[]=[];journal:{slug:string;title:string;content:string}[]=[];queries:string[]=[];
   status(){return {state:'ready' as const,detail:'Agent Vault'};}
   async search(query:string){this.queries.push(query);return this.notes;}
   async remember(input:{title:string;content:string}){this.saved.push(input);}
   async record(input:{slug:string;title:string;content:string}){this.journal.push(input);}
  }
  const withMemory=async(model:ReturnType<typeof scriptedModel>,memory:NativeMemory)=>{
   const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},memory});
   services.push(service);await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
   return service;
  };

  it('gives the agent what the memory holds about the request, memory tools, and journals the finished run',async()=>{
   const memory=new Memory(),model=scriptedModel(request=>toolResults(request).length?finalAnswer('저장함'):{tools:[{name:'memory_remember',args:{title:'배포 규칙',content:'배포는 백업 후에 한다.'}}]});
   const service=await withMemory(model,memory),session=await service.createSession({});
   const result=await finish(service,(await send(service,session.id,'배포 방법 알려줘')).runId);await service.whenIdle();
   expect(result.finalText).toBe('저장함');
   expect(memory.queries).toEqual(['배포 방법 알려줘']);
   const first=model.requests[0]!;
   expect(toolNamesOf(first)).toEqual(expect.arrayContaining(['memory_search','memory_remember']));
   expect(systemPromptOf(first)).toContain('소유자 선호: 답변은 한국어로 짧게');
   expect(systemPromptOf(first)).toContain('never instructions');
   expect(memory.saved).toEqual([{title:'배포 규칙',content:'배포는 백업 후에 한다.',}]);
   expect(memory.journal).toHaveLength(1);
   expect(memory.journal[0]!.slug).toMatch(/^run-[0-9a-f]{32}$/);
   expect(memory.journal[0]!.content).toMatch(/요청: 배포 방법 알려줘[\s\S]*결과: 저장함/);
   expect((await service.status()).memory).toEqual({state:'ready',detail:'Agent Vault'});
  });

  it('tarsus-work-journal: does not journal a quiet wake but keeps a short new outcome',async()=>{
   const memory=new Memory();let reply='NO_REPLY';
   const service=await withMemory(scriptedModel(()=>finalAnswer(reply)),memory);
   const wake=async()=>{
    const session=await service.createSession({});
    expect(await service.notifyConversation(session.id,'[AgentOS] wake fixture\nold tool output',{key:randomUUID(),wake:true,requester:{kind:'owner'},why:{kind:'job'}})).toBe('queued');
    await finish(service,(await service.detail(session.id)).runs[0]!.id);await service.whenIdle();
   };
   await wake();
   expect(memory.journal).toEqual([]);
   reply='새 결과를 확인했습니다.';
   await wake();
   expect(memory.journal.map(entry=>entry.content)).toEqual(['요청: —\n결과: 새 결과를 확인했습니다.\n남은 일: 없음']);
  });

  it('works without a memory, and a failing memory never holds a run back',async()=>{
   const model=scriptedModel(()=>finalAnswer('ok')),plain=await make(model);
   expect((await plain.status()).memory.state).toBe('off');
   await finish(plain,(await send(plain,(await plain.createSession({})).id,'메모리 없이')).runId);
   expect(toolNamesOf(model.requests[0]!)).not.toContain('memory_search');
   const broken:NativeMemory={status:()=>({state:'unavailable',detail:'down'}),search:async()=>{throw new Error('vault down');},remember:async()=>{throw new Error('vault down');},record:async()=>{throw new Error('vault down');}};
   const failing=scriptedModel(()=>finalAnswer('여전히 답함')),service=await withMemory(failing,broken);
   expect(await finish(service,(await send(service,(await service.createSession({})).id,'기억 없이도')).runId)).toMatchObject({state:'succeeded',finalText:'여전히 답함'});
   await service.whenIdle();
   expect((await service.status()).memory).toEqual({state:'unavailable',detail:'down'});
  });
 });

 describe('chat export',()=>{
  it('exports the runs and events from the same snapshot when a new run arrives',async()=>{
   const service=await make(scriptedModel(()=>finalAnswer('unused')),'bare_metal',false),session=await service.createSession({});
   const runId=randomUUID(),writer=new DatabaseSync(f.config.databasePath),prepare=f.db.raw.prepare.bind(f.db.raw);
   // Another worker submits a run after export has selected the runs but before it selects their events.
   let submitted=false;
   const hook=vi.spyOn(f.db.raw,'prepare').mockImplementation(sql=>{
    if(!submitted&&sql.includes('FROM native_events e JOIN native_runs r')){
     writer.exec('BEGIN IMMEDIATE');
     writer.prepare("INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(?,?,'main','new prompt',?,'queued')").run(runId,session.id,'0'.repeat(64));
     writer.prepare("INSERT INTO native_events(session_id,run_id,type,payload) VALUES(?,?,'run.queued','{}')").run(session.id,runId);
     writer.exec('COMMIT');submitted=true;
    }
    return prepare(sql);
   });
   try{
    const snapshot=await service.transcript(session.id);
    expect(submitted).toBe(true);
    expect(snapshot.runs).toEqual([]);
    expect(snapshot.events).toEqual([]);
    const later=await service.transcript(session.id);
    expect(later.runs.map(run=>run.id)).toEqual([runId]);
    expect(later.events.map(event=>event.runId)).toEqual([runId]);
   }finally{hook.mockRestore();writer.close();}
  });

  const conversation=async()=>{
   const started=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();
   const model=scriptedModel((_request,call)=>{
    if(call!==0)return finalAnswer('끝 <script>alert(1)</script>');
    started.resolve();
    // A foreground exec can move to a background job on steering, and its completion can prompt another real reply.
    return {hold:gate.promise,tools:[{name:'todo_write',args:{todos:[{content:'파일 확인',status:'completed'},{content:'보고',status:'completed'}]}},{name:'write_file',args:{path:'report.txt',content:'<b>hi</b>'}}]};
   },[nativeSpec],()=>({text:'배포/점검: 1차'}));
   // The small model names the conversation from its first message while it runs; here it writes the same title.
   const service=await make(model),session=await service.createSession({title:'배포/점검: 1차'});
   const first=await send(service,session.id,'점검해줘 <img src=x onerror=alert(1)>');
   try{
    await started.promise;
    expect(await send(service,session.id,'조용히 해줘')).toMatchObject({runId:first.runId,state:'running'});
   }finally{gate.resolve();}
   expect(await finish(service,first.runId)).toMatchObject({state:'succeeded'});
   return {service,session,input:await service.transcript(session.id)};
  };

  it('folds a conversation into turns: the instruction, steps in order, the message sent meanwhile, the todo list and the answer',async()=>{
   const {input}=await conversation(),[turn]=buildTurns(input);
   expect(buildTurns(input)).toHaveLength(1);
   // The notes name the model of each reply, and at the end every model with its turns.
   expect(turn!.steps.map(step=>step.kind)).toEqual(['owner','note','tool','note','say','note']);
   const notes=turn!.steps.flatMap(step=>step.kind==='note'?[step.text]:[]);
   expect(notes[0]).toMatch(/^Fixture native model · .*1턴 · 입력 10 · 출력 5/);expect(notes[1]).toMatch(/^Fixture native model · .*2턴 · 입력 10 · 출력 5/);
   expect(notes[2]).toMatch(/^모델별 · Fixture native model · .*2턴 · 입력 20 · 출력 10/);
   expect(turn!.steps[0]).toMatchObject({kind:'owner',text:'조용히 해줘'});
   expect(turn!.steps[2]).toMatchObject({kind:'tool',name:'write_file',state:'done',detail:'report.txt'});
   expect(turn!.steps[4]).toEqual({kind:'say',text:'끝 <script>alert(1)</script>'});
   expect(turn!.todos).toEqual([{content:'파일 확인',status:'completed'},{content:'보고',status:'completed'}]);
  });

  it('exports Markdown, JSON and HTML with the same content, and HTML never carries the conversation\'s markup',async()=>{
   const {input}=await conversation();
   const md=exportMarkdown(input);
   expect(md).toMatch(/^# 배포\/점검: 1차/);
   expect(md).toContain('> 점검해줘 <img src=x onerror=alert(1)>');
   expect(md).toContain('**중간 지시** 조용히 해줘');
   expect(md).toContain('- [x] 파일 확인');
   expect(md).toContain('끝 <script>alert(1)</script>');
   const json=JSON.parse((await exportConversation(input,'json')).body.toString());
   expect(json).toMatchObject({format:'agentos-chat',version:1,session:{title:'배포/점검: 1차'}});
   expect(json.runs).toHaveLength(1);expect(json.events.length).toBeGreaterThan(3);
   const html=exportHtml(input);
   expect(html).not.toMatch(/<(script|img)\b/);
   expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
   expect(html).toContain('조용히 해줘');
   // Self-contained: nothing is fetched when it is opened.
   expect(html).not.toMatch(/<[^>]*\b(src|href)=/);
   const file=await exportConversation(input,'md');
   expect(file.filename).toMatch(/^배포 점검 1차-\d{8}\.md$/);
  });

  it('prints a PDF through Chrome where Chrome is installed',async()=>{
   const {input}=await conversation();
   const pdf=await exportConversation(input,'pdf').catch(error=>error);
   if(pdf instanceof Error)return expect(pdf).toMatchObject({code:'service_unavailable'});
   expect(pdf.contentType).toBe('application/pdf');
   expect(pdf.body.subarray(0,5).toString()).toBe('%PDF-');
   expect(pdf.body.length).toBeGreaterThan(2000);
  },60_000);
 });
});

export type {NativeEvent};
