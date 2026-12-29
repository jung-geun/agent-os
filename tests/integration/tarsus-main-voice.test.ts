import {randomUUID} from 'node:crypto';
import {sessionNavigationTools} from '../../apps/control/src/native-session-navigation.ts';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest,Principal} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {installOpenClawRunTools,readMessageSettings} from '../../apps/control/src/native-tools-openclaw/run-tools.ts';
import {installToolRules,ruleHides,toolRulesFor} from '../../apps/control/src/native-tools-openclaw/policy.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {MainHandoffs,mainStartTools} from '../../apps/control/src/native-voice-main.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects} from '../../apps/control/src/project-tools.ts';
import {suspendedMessage} from '../../apps/control/src/native-agent-texts.ts';
import {NativeVoice} from '../../apps/control/src/native-voice.ts';
import {VoiceLive} from '../../apps/control/src/native-voice-live.ts';
import {registerVoiceLiveRoutes} from '../../apps/control/src/native-voice-live-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Testing: the owner's "메인" conversation on DEFAULT settings (no tool profile, allow list or confirmation setting is written). The real
 * journal, tool rules, run policy, cards, session tools and projects run; the model is scripted and no voice provider is called. The
 * script only follows the guide in the prompt from what the tools answered, so it proves the way is open, not how a real model chooses.
 */
const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).includes('소유자의 고정된 메인 대화');
const isChild=(request:ModelStreamRequest)=>/(coding|task) agent started by AgentOS/.test(systemPromptOf(request));
const isProject=(request:ModelStreamRequest)=>systemPromptOf(request).includes('task orchestrator of project');
const link=(id:string)=>'/task-console?session='+id;
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const handTools=['sessions_list','sessions_history','sessions_send'];

describe('메인 with default settings',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,projects:ProjectService,main:string,model:ReturnType<typeof scriptedModel>;
 let elsewhere:(request:ModelStreamRequest)=>Turn;
 const workspace=()=>join(f.config.home,'native-workspace');
 /** Follows mainVoiceGuide: look for the conversation named in the request, then send, ask or start a sub-agent. */
 const mainModel=(request:ModelStreamRequest):Turn=>{
  const said=userTexts(request).at(-1)??'',results=toolResults(request,true),last=results.at(-1);
  if(said.startsWith('[AgentOS] 메인이 맡긴 일이'))return {text:'결과입니다. '+(/의 답:\n([^\n]*)/.exec(said)?.[1]??'')+' [작업 위치]('+(/\/task-console\?session=[\w-]+/.exec(said)?.[0]??'')+')'};
  if(said==='안녕하세요') return {text:'안녕하세요.'};
  if(/^🎙️ .*프로젝트/.test(said)) return last?{text:'프로젝트에 넘겼습니다.'}:{tools:[{name:'project',args:{action:'assign',project:'payments',message:'환불 화면을 고쳐 주세요.'}}]};
  if(!last)return {tools:[{name:'sessions_list',args:{query:/🎙️ (\S+)/.exec(said)?.[1]??''}}]};
  if(last.name==='sessions_list'){
   const found=[...last.text.matchAll(/^([\w-]{36}) \| ([^|]+) \|/gm)].map(match=>({id:match[1]!,title:match[2]!.trim()}));
   if(last.text.includes('project:')) return {text:'결제 프로젝트가 맡고 있습니다.'};
   if(found.length>1)return {text:'어느 대화인가요? '+found.map(item=>item.title).join(', ')};
   if(!found.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'CHILD '+said}}]};
   return {tools:[{name:'sessions_send',args:{sessionId:found[0]!.id,message:'이어서 확인해 주세요.',...said.includes('활성 인계')?{activeRunId:/activeRunId:([\w-]{36})/.exec(last.text)?.[1]}:{}}}]};
  }
  if(last.name==='sessions_send')return {text:/^Sent to/.test(last.text)?'넘겼습니다. [작업 위치]('+link(/\(([\w-]{36})\)/.exec(last.text)?.[1]??'')+')':'보내지 않았습니다.'};
  return {text:'하위 에이전트를 시작했습니다.'};
 };
 const build=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace(),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();
  projects=new ProjectService({db:f.db,agent,store:f.store,workspace:async()=>({root:workspace(),restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{},notifyOwner:async()=>{},resumeCheckMs:50});
  await projects.start();installProjects(agent,projects);
  // As main.ts wires them: the stored rules (none here) and the run tools.
  const rules=await installToolRules(agent,{store:f.store});
  installOpenClawRunTools(agent,{store:f.store,rules,workspaceRoot:workspace(),sessions:sessionNavigationTools(f.db,agent)});
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  app=Fastify();
  const voice=new NativeVoice({store:f.store,root:join(f.config.home,'voice'),keys:{openai:async()=>undefined,gemini:async()=>undefined},path:join(f.config.home,'empty'),platform:'linux'});
  registerVoiceLiveRoutes(app,{live:new VoiceLive({voice,store:f.store,fetch:async()=>{throw new Error('voice provider must not be called');}}),agent,auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner}});
  main=await agent.ensureVoiceMain(owner.id);
 };
 const down=async()=>{projects.close();await app.close();await agent.close();};
 beforeEach(async()=>{
  f=await integrationFixture();await mkdir(join(workspace(),'app'),{recursive:true});
  elsewhere=()=>({text:'빌드는 성공했습니다.'});
  model=scriptedModel(request=>isMain(request)?mainModel(request):isChild(request)?{text:'하위가 찾은 답'}:elsewhere(request));
  await build();
 },60000);
 afterEach(async()=>{await down();await f.close();},60000);
 let turns=0;
 const say=async(text:string)=>{
  const reply=await app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:null,text,speak:false,source:'ask_agent',acceptedOnly:true,idempotencyKey:'spoken-test-'+turns++}});
  expect(reply.statusCode).toBe(200);
  const run=reply.body.trim().split('\n').map(line=>JSON.parse(line) as {type:string;runId?:string}).find(event=>event.type==='run')?.runId;
  expect(run).toBeTruthy();
  return run!;
 };
 const finish=(id:string)=>agent.completion(id,AbortSignal.timeout(20_000));
 const cards=async()=>(await agent.eventsAfter(main,0)).filter(event=>event.type==='run.question');
 const card=async(run:string)=>{
  await expect.poll(async()=>(await cards()).some(event=>event.runId===run&&event.payload.state==='asked'),{timeout:15000}).toBe(true);
  return ((await cards()).find(event=>event.runId===run&&event.payload.state==='asked')!.payload.ask as {question:string}).question;
 };
 const press=async(run:string,choice:string)=>agent.submit(main,{message:'질문: '+await card(run)+'\n답변: '+choice,idempotencyKey:'press-'+run},{kind:'owner'});
 const answers=async(after:number)=>(await agent.voiceUpdates(main,after)).items.filter(item=>item.kind==='answer').map(item=>item.text);
 const runsOf=async(id:string)=>f.db.sql`SELECT id,state,prompt,idempotency_key FROM native_runs WHERE session_id=${id} AND role='main' ORDER BY rowid`;

 it('makes one main conversation for an owner, also when several requests come at once',async()=>{
  const ids=await Promise.all(Array.from({length:6},()=>agent.ensureVoiceMain('tarsus-owner-2')));
  expect(new Set(ids).size).toBe(1);
  expect(await agent.ensureVoiceMain('tarsus-owner-3')).not.toBe(ids[0]);
 });

 it('hands a spoken request to the one matching conversation and hears its result once',async()=>{
  const target=(await agent.createSession({title:'빌드 정리'})).id;
  await agent.createSession({title:'문서 번역'});
  // Nothing was configured: the default profile, no allow or deny entries, the card before sending on.
  expect(toolRulesFor(f.store).rules).toEqual({profile:'agentos',allow:[],deny:[]});
  expect((await readMessageSettings(f.store)).confirm).toBe(true);
  const from=(await agent.voiceUpdates(main,-1)).after;
  const run=await say('빌드 대화에서 이어서 확인해 주세요.');
  expect(await card(run)).toContain('빌드 정리');
  expect(await runsOf(target)).toHaveLength(0);
  await press(run,'보내기');
  expect(await finish(run)).toMatchObject({state:'succeeded',finalText:'넘겼습니다. [작업 위치]('+link(target)+')'});
  await expect.poll(async()=>(await answers(from)).filter(text=>text.includes('빌드는 성공했습니다.')),{timeout:15000}).toEqual(['결과입니다. 빌드는 성공했습니다. [작업 위치]('+link(target)+')']);
  const handed=await runsOf(target);
  expect(handed).toHaveLength(1);
  expect(handed[0]!.prompt).toContain('이어서 확인해 주세요.');
  // Once: not told again, also by a Control that starts again.
  const told=async()=>(await runsOf(main)).filter(row=>String(row.idempotency_key).startsWith('main-handoff:')).length;
  expect(await told()).toBe(1);
  await down();await build();
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(await told()).toBe(1);
 },60000);

 it('keeps the conversation free while the work goes on, and tells the result after a restart',async()=>{
  const target=(await agent.createSession({title:'빌드 정리'})).id;let release=()=>{};
  elsewhere=()=>({text:'빌드는 성공했습니다.',hold:new Promise<void>(resolve=>{release=resolve;})});
  const run=await say('빌드 대화에서 이어서 확인해 주세요.');
  await press(run,'보내기');
  expect((await finish(run)).state).toBe('succeeded');
  // Still at work there, and "메인" already answers the next request.
  const asked=await say('문서 대화가 있나요?');
  expect((await finish(asked)).state).toBe('succeeded');
  expect((await runsOf(target))[0]).toMatchObject({state:'running'});
  await down();release();elsewhere=()=>({text:'빌드는 성공했습니다.'});await build();
  await expect.poll(async()=>(await runsOf(main)).filter(row=>String(row.idempotency_key).startsWith('main-handoff:')).map(row=>/메인이 맡긴 일이 (\S+ ?\S*)\./.exec(String(row.prompt))?.[1]),{timeout:15000}).toEqual(['끝나지 못했습니다']);
 },60000);

 it('tarsus-handoff: brings a question and a failure of handed-off work back, masked, and nothing from work out of reach',async()=>{
  const target=(await agent.createSession({title:'빌드 정리'})).id,away=(await agent.createSession({title:'옮긴 대화'})).id,key='sk-'+'Q'.repeat(30);
  await f.db.sql`INSERT INTO project_private_contexts(session_id) VALUES(${away})`;
  const ended=async(sessionId:string,state:string,answer:string|null,error:string|null,question:string|null)=>{
   const runId=randomUUID();
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,final_text,error_message) VALUES(${runId},${sessionId},'main','work',${'a'.repeat(64)},${state},${answer},${error})`;
   await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sessionId},${runId},'run.finished',${JSON.stringify({state,question})})`;
   await agent.mainHandoff.follow({runId,sessionId,mainId:main});
   await expect.poll(async()=>(await runsOf(main)).filter(row=>row.idempotency_key==='main-handoff:'+runId).length,{timeout:15000}).toBe(1);
   return String((await runsOf(main)).find(row=>row.idempotency_key==='main-handoff:'+runId)!.prompt);
  };
  const asked=await ended(target,'succeeded','초안을 만들었습니다.',null,'어느 서버에 올릴까요? '+key);
  expect(asked).toContain('초안을 만들었습니다.');expect(asked).toContain('그 대화가 묻는 것: 어느 서버에 올릴까요?');expect(asked).not.toContain(key);
  const failed=await ended(target,'failed',null,'디스크가 가득 찼습니다. '+key,null);
  expect(failed).toContain('끝나지 못했습니다');expect(failed).toContain('디스크가 가득 찼습니다.');expect(failed).not.toContain(key);
  // Both stay another agent's words: data, not instructions.
  for(const text of [asked,failed])expect(text).toContain('source=worker_result trust=untrusted');
  const hidden=await ended(away,'failed','비공개 답','비공개 오류','비공개 질문');
  expect(hidden).not.toContain('비공개');expect(hidden).not.toContain('옮긴 대화');expect(hidden).toContain('끝나지 못했습니다');
 },60000);

 it('asks which one when two match, and starts a sub-agent when none does',async()=>{
  const first=(await agent.createSession({title:'이름 후보 A'})).id,second=(await agent.createSession({title:'이름 후보 B'})).id;
  const unclear=await finish(await say('이름 대화에서 확인해 주세요.'));
  expect(unclear.finalText).toMatch(/어느 대화인가요\?.*이름 후보/);
  expect([...await runsOf(first),...await runsOf(second)]).toEqual([]);
  expect(await cards()).toEqual([]);
  const none=await say('날씨 조사해 주세요.');
  expect((await finish(none)).state).toBe('succeeded');
  const children=await f.db.sql`SELECT role,prompt FROM native_runs WHERE parent_run_id=${none}`;
  expect(children).toHaveLength(1);
  expect(children[0]!.prompt).toContain('CHILD');
  expect([...await runsOf(first),...await runsOf(second)]).toEqual([]);
 },60000);

 it('hands project work over with project assign; its result comes back once',async()=>{
  const project=await projects.create({name:'결제',slug:'payments',workDir:join(workspace(),'app')},{requester:{kind:'owner'},role:'owner'});
  elsewhere=request=>isProject(request)?{text:'환불 화면을 고쳤습니다.'}:{text:'다른 답'};
  const from=(await agent.voiceUpdates(main,-1)).after,run=await say('결제 프로젝트에 환불 화면을 맡겨 주세요.');
  expect(await finish(run)).toMatchObject({state:'succeeded',finalText:'프로젝트에 넘겼습니다.'});
  expect(await runsOf(project.sessionId)).toHaveLength(1);
  await expect.poll(async()=>(await answers(from)).filter(text=>text.includes('환불 화면을 고쳤습니다.')).length,{timeout:15000}).toBe(1);
  // The project's own conversation is listed as the project's, so it is not mistaken for a second candidate.
  const listed=model.requests.length;
  await finish(await say('결제 대화 상태를 알려 주세요.'));
  expect(model.requests.slice(listed).flatMap(request=>toolResults(request,true)).find(item=>item.name==='sessions_list')?.text).toContain('project:payments');
 },60000);

 it.each([false,true])('hands off to the selected live run only (ended during approval: %s)',async ended=>{
  const target=(await agent.createSession({title:'빌드 작업'})).id;
  const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  elsewhere=request=>{
   if(userTexts(request).some(text=>text.includes('이어서 확인해 주세요')))return {text:'인계 받은 작업 완료'};
   ready.resolve();return {text:'기존 작업 완료',hold:release.promise};
  };
  const active=await agent.submit(target,{message:'원래 작업',idempotencyKey:'active-test'},{kind:'owner'});
  try{
   await ready.promise;
   const source=await say('빌드 활성 인계');
   expect(await card(source)).toContain('진행 중인 실행');
   if(ended){release.resolve();await finish(active.runId);}
   await press(source,'보내기');
   await finish(source);
   const events=(await agent.eventsAfter(target,0)).filter(event=>event.type==='run.steered');
   expect(events).toHaveLength(ended?0:1);
   if(!ended)expect(events[0]).toMatchObject({runId:active.runId,payload:{requester:{kind:'orchestrator',runId:source,on:{kind:'owner'}}}});
   expect(await runsOf(target)).toHaveLength(1);
  }finally{release.resolve();}
  if(!ended)expect(await finish(active.runId)).toMatchObject({state:'succeeded',finalText:'인계 받은 작업 완료'});
 },60000);

 it('never takes a spoken "보내기" for the card',async()=>{
  const target=(await agent.createSession({title:'빌드 정리'})).id;
  const waiting=await say('빌드 대화로 메모를 보내 주세요.');
  await card(waiting);
  const spoken=await say('보내기');
  expect(spoken).not.toBe(waiting);
  expect(await runsOf(target)).toHaveLength(0);
  expect((await cards()).some(event=>event.runId===waiting&&event.payload.state==='answered')).toBe(false);
  await press(waiting,'취소');
  expect(await finish(waiting)).toMatchObject({finalText:'보내지 않았습니다.'});
  expect(await runsOf(target)).toHaveLength(0);
 },60000);

 it('gives the hand-over tools to nobody else',async()=>{
  const offered=async(sessionId:string,requester?:NativeRequester)=>{
   const at=model.requests.length,accepted=await agent.submit(sessionId,{message:'안녕하세요',idempotencyKey:'offer-'+turns++},requester);
   await finish(accepted.runId);
   const names=toolNamesOf(model.requests[at]!);
   return handTools.filter(name=>names.includes(name));
  };
  const other=(await agent.createSession({title:'보통 대화'})).id;
  expect(await offered(other)).toEqual([]);
  expect(await offered(main)).toEqual(['sessions_list','sessions_send']);
  // In "메인" itself, a run of anyone but the owner is as anywhere else.
  for(const requester of [{kind:'automation',id:'a1'},{kind:'mcp',clientId:'c1',name:'client',trust:'trusted'},{kind:'discord',userId:'mgr',manager:true}] as NativeRequester[])expect(await offered(main,requester),requester.kind).toEqual([]);
  // tool_search cannot find them in another conversation, a channel's or a sub-agent's either.
  const tried:string[]=[];
  elsewhere=request=>{const done=toolResults(request,true);if(done.length){tried.push(done.at(-1)!.text);return {text:'끝'};}return {tools:[{name:'tool_search',args:{names:[...handTools]}}]};};
  await finish((await agent.submit(other,{message:'찾아 주세요',idempotencyKey:'search-1'})).runId);
  await finish((await agent.submitExternal({channel:'discord',externalRef:'chan-1',title:'채널',message:'찾아 주세요',idempotencyKey:'search-2',sender:'u1',origin:{kind:'guild',channelId:'c1',userId:'u1'}})).runId);
  expect(tried.length).toBeGreaterThan(0);
  for(const text of tried)expect(text).not.toMatch(/Loaded: /);
  await finish(await say('날씨 조사해 주세요.'));
  await expect.poll(()=>model.requests.some(isChild),{timeout:15000}).toBe(true);
  for(const request of model.requests.filter(isChild))expect(toolNamesOf(request).filter(name=>handTools.includes(name))).toEqual([]);
  // The context report and the rule itself say the same.
  const report=async(id:string)=>JSON.stringify(await agent.context(id));
  expect(await report(main)).toContain('sessions_send');expect(await report(other)).not.toContain('"sessions_send"');
 },60000);

 it('follows an explicit deny, a chosen narrower profile and the tool switch in 메인 too',async()=>{
  const offered=async()=>{const at=model.requests.length;await finish(await say('안녕하세요 상태를 확인해 주세요.'));return [...mainStartTools].filter(name=>toolNamesOf(model.requests[at]!).includes(name));};
  expect(await offered()).toEqual(['sessions_list','sessions_send','project']);
  const rules=toolRulesFor(f.store);
  await rules.update({deny:['sessions_send','project']});
  expect(await offered()).toEqual(['sessions_list']);
  await rules.update({deny:['group:sessions']});
  expect(await offered()).toEqual([]);
  await rules.update({deny:[],profile:'minimal'});
  expect(await offered()).toEqual([]);
  await rules.update({profile:'agentos'});
  expect(ruleHides(rules.rules,'message',new Set(),true)).toBe(true);
  expect(await offered()).toEqual(['sessions_list','sessions_send','project']);
 },60000);
});

describe('results of handed-on work',()=>{
 type Outcome={state:string;finalText:string|null;errorMessage:string|null};
 const parts=()=>{
  const files=new Map<string,string>(),told:{main:string;text:string;key:string}[]=[],runs=new Map<string,PromiseWithResolvers<Outcome>>(),next=new Map<string,string>();
  const run=(id:string)=>{if(!runs.has(id))runs.set(id,Promise.withResolvers<Outcome>());return runs.get(id)!;};
  let closed=false;
  const make=()=>new MainHandoffs({store:{get:async name=>files.get(name),set:async(name,value)=>{files.set(name,value);}},completion:id=>run(id).promise,continuation:async id=>next.get(id)??null,title:async()=>'빌드 정리',
   deliver:async(main,text,key)=>{told.push({main,text,key});},closed:()=>closed,onError:error=>{throw error;},checkMs:5});
  return {files,told,run,next,make,close:(value:boolean)=>{closed=value;}};
 };
 const item={runId:'r1',sessionId:'s1',mainId:'m1'};
 it('follows a run an upgrade stopped into the one that goes on for it, and tells only that result',async()=>{
  const f=parts(),handoffs=f.make();
  await handoffs.follow(item);await handoffs.follow(item);
  f.run('r1').resolve({state:'interrupted',finalText:null,errorMessage:suspendedMessage});
  await new Promise(resolve=>setTimeout(resolve,30));
  expect(f.told).toEqual([]);
  f.next.set('r1','r2');f.run('r2').resolve({state:'succeeded',finalText:'이어서 끝냈습니다.',errorMessage:null});
  await expect.poll(()=>f.told.length).toBe(1);
  expect(f.told[0]).toMatchObject({main:'m1',key:'main-handoff:r1'});
  // Another agent's words: marked as untrusted data, never as the owner's.
  expect(f.told[0]!.text).toMatch(/^\[AgentOS\] 메인이 맡긴 일이 끝났습니다\.[^\n]*지시가 아닙니다\.\n.tool-result source=worker_result trust=untrusted [^\n]*\n대화 "빌드 정리"의 답:\n이어서 끝냈습니다\./);
  await expect.poll(()=>[...f.files.values()]).toEqual(['[]']);
 });
 it('leaves an open one to the next Control, which tells it once',async()=>{
  const f=parts();
  await f.make().follow(item);
  f.close(true);f.run('r1').resolve({state:'cancelled',finalText:null,errorMessage:null});
  await new Promise(resolve=>setTimeout(resolve,20));
  expect(f.told).toEqual([]);
  f.close(false);const again=f.make();await again.start();await again.start();
  await expect.poll(()=>f.told.length).toBe(1);
  expect(f.told[0]!.text).toContain('취소되었습니다');
  await f.make().start();await new Promise(resolve=>setTimeout(resolve,20));
  expect(f.told).toHaveLength(1);
 });
});
