import {randomUUID} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest,Principal} from '@agent-os/contracts';
import {installOpenClawRunTools} from '../../apps/control/src/native-tools-openclaw/run-tools.ts';
import {installToolRules} from '../../apps/control/src/native-tools-openclaw/policy.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
import {NativeVoice} from '../../apps/control/src/native-voice.ts';
import {VoiceLive} from '../../apps/control/src/native-voice-live.ts';
import {answerWords,parseVoiceRoute,refersBack,VoiceWork,voiceRoutePrompt,type VoiceWorkHost} from '../../apps/control/src/native-voice-work.ts';
import {registerVoiceLiveRoutes} from '../../apps/control/src/native-voice-live-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Testing: several spoken requests in one call while "메인" works on a long one (native-voice-work.ts). The real journal, queue, scheduler,
 * tool rules, cards and session tools run on default settings. The model and the judgement of each request are scripted, and no voice
 * provider is called: this proves what happens for a judgement, not how well a real model judges.
 */
const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).includes('소유자의 고정된 메인 대화');
const isApart=(request:ModelStreamRequest)=>systemPromptOf(request).includes('메인 대화와 따로 처리하는 작업 대화');
const link=(id:string)=>'/task-console?session='+id;
const owner:Principal={id:'owner:test',kind:'owner',permissions:['*'],prefixes:['']};
const long='긴 보고서를 작성해 주세요';

describe('spoken requests while 메인 works',()=>{
 let f:IntegrationFixture,app:FastifyInstance,agent:NativeAgentService,main:string,model:ReturnType<typeof scriptedModel>;
 let gates:Map<string,PromiseWithResolvers<void>>,judged:string[],judge:(request:string,work:string)=>string,elsewhere:(request:ModelStreamRequest)=>Turn;
 const workspace=()=>join(f.config.home,'native-workspace');
 /** Work that mentions `word` waits until the test opens its gate. */
 const hold=(word:string)=>{const gate=Promise.withResolvers<void>();gates.set(word,gate);return ()=>{gates.delete(word);gate.resolve();};};
 const held=(said:string)=>{const gate=[...gates].find(([word])=>said.includes(word))?.[1];return gate?{hold:gate.promise}:{};};
 const mainModel=(request:ModelStreamRequest):Turn=>{const said=userTexts(request).at(-1)??'';return {text:'메인 답: '+said,...held(said)};};
 /** Follows voiceWorkGuide: a request that names a conversation goes there, any other is done here. */
 const apartModel=(request:ModelStreamRequest):Turn=>{
  const said=userTexts(request).at(-1)??'',last=toolResults(request,true).at(-1),named=/🎙️ (\S+) 대화/.exec(said)?.[1];
  if(said.includes('메인으로직접'))return last?{text:'보내지 않았습니다: '+last.text}:{tools:[{name:'sessions_send',args:{sessionId:main,message:'되돌리기'}}]};
  if(said.includes('나눠서'))return last?{text:'하위 에이전트에 맡겼습니다.'}:{tools:[{name:'spawn_agent',args:{role:'task',task:'CHILD 자료 찾기'}}]};
  if(said.startsWith('[AgentOS]'))return {text:'하위 결과를 정리했습니다.'};
  if(!named)return {text:'따로 한 답: '+said,...held(said)};
  if(!last)return {tools:[{name:'sessions_list',args:{query:named}}]};
  if(last.name==='sessions_list'){
   const found=[...last.text.matchAll(/^([\w-]{36}) \| ([^|]+) \|/gm)].map(match=>({id:match[1]!,title:match[2]!.trim()}));
   if(found.length!==1)return {text:'어느 대화인가요? '+found.map(item=>item.title).sort().join(', ')};
   return {tools:[{name:'sessions_send',args:{sessionId:found[0]!.id,message:'이어서 확인해 주세요.'}}]};
  }
  return {text:/^Sent to/.test(last.text)?'넘겼습니다.':'보내지 않았습니다: '+last.text};
 };
 const build=async()=>{
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace(),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();
  const rules=await installToolRules(agent,{store:f.store});
  installOpenClawRunTools(agent,{store:f.store,rules,workspaceRoot:workspace(),sessions:{
   list:async()=>(await agent.listSessions()).items,get:id=>agent.getSession(id),turns:async()=>[],handoff:agent.mainHandoff,
   create:title=>agent.createSession({title}),submit:(id,input,requester)=>agent.submit(id,input,requester,true),completion:(id,signal)=>agent.completion(id,signal),
  }});
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  app=Fastify();
  const voice=new NativeVoice({store:f.store,root:join(f.config.home,'voice'),keys:{openai:async()=>undefined,gemini:async()=>undefined},path:join(f.config.home,'empty'),platform:'linux'});
  registerVoiceLiveRoutes(app,{live:new VoiceLive({voice,store:f.store,fetch:async()=>{throw new Error('voice provider must not be called');}}),agent,auth:{ownerPrincipal:async()=>owner,requireOwnerMutation:async()=>owner}});
  main=await agent.ensureVoiceMain(owner.id);
 };
 const down=async()=>{await app.close();await agent.close();};
 beforeEach(async()=>{
  f=await integrationFixture();await mkdir(workspace(),{recursive:true});
  gates=new Map();judged=[];judge=()=>'{"route":"independent"}';elsewhere=request=>({text:'그 대화의 답',...held(userTexts(request).at(-1)??'')});
  model=scriptedModel(request=>isMain(request)?mainModel(request):isApart(request)?apartModel(request):elsewhere(request),[nativeSpec],request=>{
   if(!systemPromptOf(request).startsWith('You route a spoken request'))return {text:'자동 제목'};
   const content=userTexts(request).at(-1)??'',said=/<request>\n([\s\S]*)\n<\/request>/.exec(content)![1]!;
   judged.push(said);return {text:judge(said,content)};
  });
  await build();
 },60000);
 afterEach(async()=>{for(const gate of gates.values())gate.resolve();await down();await f.close();},60000);
 let turns=0;
 const post=(text:string,key='dispatch-test-'+turns++,more={})=>app.inject({method:'POST',url:'/api/native-agent/voice/live/turn',payload:{sessionId:null,text,speak:false,source:'ask_agent',acceptedOnly:true,idempotencyKey:key,...more}});
 const events=(body:string)=>body.trim().split('\n').map(item=>JSON.parse(item) as {type:string;runId?:string;sessionId?:string;text?:string;code?:string});
 const say=async(text:string,key?:string)=>{
  const reply=await post(text,key),lines=events(reply.body);
  expect(reply.statusCode).toBe(200);
  expect(lines.find(item=>item.type==='session')?.sessionId).toBe(main);
  const run=lines.find(item=>item.type==='run')?.runId;
  expect(run,reply.body).toBeTruthy();
  return run!;
 };
 const finish=(id:string)=>agent.completion(id,AbortSignal.timeout(20_000));
 const runsOf=async(id:string)=>f.db.sql`SELECT id,state,prompt,final_text,idempotency_key FROM native_runs WHERE session_id=${id} AND role='main' ORDER BY rowid`;
 const stateOf=async(id:string)=>String((await f.db.sql`SELECT state FROM native_runs WHERE id=${id}`)[0]!.state);
 const apart=async()=>(await f.db.sql`SELECT session_id,min(rowid) AS n FROM native_voice_requests GROUP BY session_id ORDER BY n`).map(row=>String(row.session_id));
 const answers=async(after:number)=>(await agent.voiceUpdates(main,after)).items.filter(item=>item.kind==='answer').map(item=>item.text);
 const now=async()=>(await agent.voiceUpdates(main,-1)).after;
 const running=async(id:string)=>expect.poll(()=>stateOf(id),{timeout:15000}).toBe('running');
 const cardIn=async(id:string)=>{
  let question='';
  await expect.poll(async()=>{const asked=(await agent.eventsAfter(id,0)).find(event=>event.type==='run.question'&&event.payload.state==='asked');question=(asked?.payload.ask as {question:string}|undefined)?.question??'';return question;},{timeout:15000}).not.toBe('');
  return question;
 };
 const press=async(id:string,choice:string)=>agent.submit(id,{message:'질문: '+await cardIn(id)+'\n답변: '+choice,idempotencyKey:'press-'+turns++},{kind:'owner'});

 it('starts a second, independent request while the first long one still runs, and tells its result once',async()=>{
  const release=hold('보고서'),first=await say(long);await running(first);
  const from=await now(),second=await say('날씨를 조사해 주세요','same-key');
  const [work]=await apart();
  await expect.poll(async()=>(await answers(from)).length,{timeout:15000}).toBe(2);
  expect(await stateOf(first)).toBe('running');
  const told=await answers(from);
  expect(told[0]).toBe('하던 일과 따로 접수했어요. [작업 위치]('+link(work!)+')');
  expect(told[1]).toBe('따로 한 답: 🎙️ 날씨를 조사해 주세요\n[작업 위치]('+link(work!)+')');
  // The words are in the one transcript of the call, and the work ran once with exactly them.
  expect((await runsOf(main)).filter(row=>row.prompt==='🎙️ 날씨를 조사해 주세요').map(row=>row.id)).toEqual([second]);
  expect((await runsOf(work!)).map(row=>row.prompt)).toEqual(['🎙️ 날씨를 조사해 주세요']);
  // The same request again is the same work; other words under its key are refused.
  expect(await say('날씨를 조사해 주세요','same-key')).toBe(second);
  expect(events((await post('다른 말을 해 주세요','same-key')).body).at(-1)).toMatchObject({type:'error',code:'idempotency_conflict'});
  expect(await apart()).toEqual([work]);expect(await runsOf(work!)).toHaveLength(1);
  release();expect(await finish(first)).toMatchObject({state:'succeeded',finalText:'메인 답: 🎙️ '+long});
  // 메인's own model later reads what was asked and where, not the other agent's answer.
  const at=model.requests.length;await finish(await say('안녕하세요 오늘 일정 알려 주세요'));
  const prompt=systemPromptOf(model.requests[at]!);
  expect(prompt).toContain('날씨를 조사해 주세요');expect(prompt).toContain(work);expect(prompt).not.toContain('따로 한 답');
  await down();await build();await new Promise(resolve=>setTimeout(resolve,300));
  expect((await runsOf(main)).filter(row=>String(row.idempotency_key).startsWith('voice-work-result:'))).toHaveLength(1);
 },60000);

 it('goes on after the page stopped listening',async()=>{
  const release=hold('보고서'),open=hold('날씨');await running(await say(long));
  // Not acceptedOnly: the page follows the spoken acknowledgement and closes; the work is another run.
  const reply=events((await post('날씨를 조사해 주세요',undefined,{acceptedOnly:false})).body);
  expect(reply.at(-1)).toMatchObject({type:'final',state:'succeeded'});
  const [work]=await apart(),[run]=await runsOf(work!);
  await running(String(run!.id));open();
  expect((await finish(String(run!.id))).state).toBe('succeeded');release();
 },60000);

 it('sends targeted work only to the active conversation it names, after the card, while 메인 stays busy',async()=>{
  const target=(await agent.createSession({title:'빌드 정리'})).id,other=(await agent.createSession({title:'문서 번역'})).id;
  const freeTarget=hold('빌드 작업'),freeOther=hold('번역 작업'),release=hold('보고서');
  const busy=(await agent.submit(target,{message:'빌드 작업',idempotencyKey:'t1'})).runId;
  await agent.submit(other,{message:'번역 작업',idempotencyKey:'t2'});
  const first=await say(long);await running(first);await running(busy);
  const from=await now();
  await say('빌드 대화에서 이어서 확인해 주세요');
  const [work]=await apart();
  expect(await cardIn(work!)).toContain('빌드 정리');
  await expect.poll(async()=>(await answers(from)).filter(text=>text.startsWith('확인이 필요해요.')&&text.includes(link(work!))).length,{timeout:15000}).toBe(1);
  // Words are no approval: not judged as work, not sent, the card stays open.
  const count=judged.length,spoken=await say('보내기');
  expect(judged).toHaveLength(count);expect(await stateOf(spoken)).toBe('queued');
  expect(await runsOf(target)).toHaveLength(1);
  await press(work!,'보내기');
  await expect.poll(async()=>(await runsOf(target)).length,{timeout:15000}).toBe(2);
  // In order there: it waits for what that agent does now.
  const sent=(await runsOf(target))[1]!;
  expect(sent.state).toBe('queued');expect(String(sent.prompt)).toContain('이어서 확인해 주세요.');
  freeTarget();
  await expect.poll(async()=>(await answers(from)).filter(text=>text==='그 대화의 답\n[작업 위치]('+link(target)+')').length,{timeout:15000}).toBe(1);
  expect(await stateOf(first)).toBe('running');
  expect((await runsOf(other)).map(row=>row.prompt)).toEqual(['번역 작업']);
  expect((await runsOf(main)).some(row=>String(row.prompt).includes('이어서 확인해 주세요.\n'))).toBe(false);
  freeOther();release();
 },60000);

 it('asks which one when two active conversations match, and never offers or accepts 메인 as the target',async()=>{
  const a=(await agent.createSession({title:'이름 후보 A'})).id,b=(await agent.createSession({title:'이름 후보 B'})).id,release=hold('보고서');
  await running(await say(long));const from=await now();
  await say('이름 대화에서 확인해 주세요');
  await expect.poll(async()=>(await answers(from)).filter(text=>text.startsWith('어느 대화인가요? 이름 후보 A, 이름 후보 B')).length,{timeout:15000}).toBe(1);
  expect([...await runsOf(a),...await runsOf(b)]).toEqual([]);
  // Not in the list, and refused when its id is used anyway; no card is shown for it.
  await say('메인 대화에 알려 주세요');
  await expect.poll(async()=>(await answers(from)).some(text=>/^어느 대화인가요\?\n/.test(text)),{timeout:15000}).toBe(true);
  await say('메인으로직접 보내 주세요');
  await expect.poll(async()=>(await answers(from)).some(text=>/^보내지 않았습니다: .*the conversation this work came from/.test(text)),{timeout:15000}).toBe(true);
  expect((await answers(from)).filter(text=>text.startsWith('확인이 필요해요.'))).toEqual([]);
  const [work]=await apart();
  expect(await agent.mainHandoff.home(work!)).toBe(main);expect(await agent.mainHandoff.home(a)).toBeNull();
  release();
 },60000);

 it('keeps corrections, chat and unclear requests in order in 메인',async()=>{
  const release=hold('보고서'),first=await say(long);await running(first);
  // A word that points back wins over a wrong judgement.
  const correction=await say('아니 그거 영어로 써 주세요');
  judge=()=>'잘 모르겠습니다';const unclear=await say('표도 넣어 주세요');
  judge=()=>'{"route":"after","item":1}';const nowhere=await say('제목을 바꿔 주세요');
  const count=judged.length,chat=await say('안녕하세요');
  expect(judged).toHaveLength(count);
  expect(await apart()).toEqual([]);
  for(const run of [correction,unclear,nowhere,chat])expect(await stateOf(run)).toBe('queued');
  release();
  for(const run of [first,correction,unclear,nowhere,chat])expect((await finish(run)).state).toBe('succeeded');
  const order=await f.db.sql`SELECT run_id FROM native_events WHERE session_id=${main} AND type='run.finished' ORDER BY seq`;
  expect(order.map(row=>row.run_id)).toEqual([first,correction,unclear,nowhere,chat]);
  // 메인 is free and nothing runs apart: no judgement, the same way as before.
  await finish(await say('날씨를 조사해 주세요'));
  expect(judged).toHaveLength(count);expect(await apart()).toEqual([]);
 },60000);

 it('puts a follow-up of work apart behind that work, in the same place',async()=>{
  const release=hold('보고서'),open=hold('날씨');await running(await say(long));
  await say('날씨를 조사해 주세요');const [work]=await apart();
  judge=(_said,content)=>content.includes('"item": 1')&&content.includes('날씨를 조사해 주세요')?'{"route":"after","item":1}':'{"route":"ordered"}';
  await say('아니 부산으로 해 주세요');
  expect(await apart()).toEqual([work]);
  const [begun,next]=await runsOf(work!);
  await running(String(begun!.id));expect(await stateOf(String(next!.id))).toBe('queued');
  open();
  expect((await finish(String(next!.id))).finalText).toBe('따로 한 답: 🎙️ 아니 부산으로 해 주세요');
  expect((await runsOf(main)).filter(row=>row.state==='queued')).toEqual([]);
  release();
 },60000);

 it('runs a bounded number apart and leaves a slot free',async()=>{
  const release=hold('보고서'),open=hold('조사');await running(await say(long));
  // Said at the same moment: counted one after another.
  const said=await Promise.all(['날씨','환율','뉴스','교통','주가'].map(topic=>say(topic+' 조사해 주세요')));
  expect(await apart()).toHaveLength(3);
  expect(await Promise.all(said.map(stateOf))).toEqual(['succeeded','succeeded','succeeded','queued','queued']);
  open();release();for(const run of said)await finish(run);
 },60000);

 it('stays in one queue when only one conversation may work at once',async()=>{
  await f.store.set(agentLimitsFile,JSON.stringify({concurrentMainRuns:1}));
  await down();await build();
  const release=hold('보고서'),first=await say(long);await running(first);
  const second=await say('날씨를 조사해 주세요');
  expect(await apart()).toEqual([]);expect(await stateOf(second)).toBe('queued');
  release();expect((await finish(second)).state).toBe('succeeded');
 },60000);

 it('keeps the permission mode, and gives the hand-over tools to the owner alone',async()=>{
  await f.db.sql`UPDATE native_sessions SET permission_mode='manual' WHERE id=${main}`;
  const release=hold('보고서');await running(await say(long));
  await say('날씨를 조사해 주세요');const [work]=await apart();
  expect((await agent.getSession(work!)).permissionMode).toBe('manual');
  await finish(String((await runsOf(work!))[0]!.id));
  const offered=()=>toolNamesOf(model.requests.at(-1)!).filter(name=>name==='sessions_send');
  const at=model.requests.length;
  await finish((await agent.submit(work!,{message:'안녕하세요',idempotencyKey:'own'},{kind:'owner'})).runId);
  expect(model.requests.length).toBe(at+1);expect(offered()).toEqual(['sessions_send']);
  await finish((await agent.submit(work!,{message:'안녕하세요',idempotencyKey:'auto'},{kind:'automation',id:'a1'})).runId);
  expect(offered()).toEqual([]);
  // Any conversation but 메인 keeps its one queue, whatever is said into it.
  const plain=(await agent.createSession({title:'보통 대화'})).id,busy=hold('작업');
  await agent.submitVoice(plain,'🎙️ 작업','v1');await agent.submitVoice(plain,'🎙️ 날씨를 조사해 주세요','v2');
  expect(await runsOf(plain)).toHaveLength(2);expect(await apart()).toEqual([work]);
  busy();release();
 },60000);

 it('tells what a sub-agent of work apart finished later',async()=>{
  const release=hold('보고서'),open=hold('CHILD');await running(await say(long));const from=await now();
  await say('자료를 나눠서 찾아 주세요');const [work]=await apart();
  await expect.poll(async()=>(await answers(from)).filter(text=>text.startsWith('하위 에이전트에 맡겼습니다.')).length,{timeout:15000}).toBe(1);
  open();
  await expect.poll(async()=>(await answers(from)).filter(text=>text==='하위 결과를 정리했습니다.\n[작업 위치]('+link(work!)+')').length,{timeout:15000}).toBe(1);
  release();
 },60000);

 it('tells work a restart cut off once',async()=>{
  hold('보고서');hold('날씨');await running(await say(long));
  await say('날씨를 조사해 주세요');const [work]=await apart();await running(String((await runsOf(work!))[0]!.id));
  await down();gates.clear();await build();
  const results=async()=>(await runsOf(main)).filter(row=>String(row.idempotency_key).startsWith('voice-work-result:')).map(row=>String(row.final_text));
  await expect.poll(async()=>(await results()).length,{timeout:15000}).toBe(1);
  expect((await results())[0]).toMatch(/^맡긴 일이 끝나지 못했습니다\./);
  await down();await build();await new Promise(resolve=>setTimeout(resolve,300));
  expect(await results()).toHaveLength(1);
 },60000);
});

describe('accepting a request step by step',()=>{
 let f:IntegrationFixture;const mainId='6f1f0c1e-0000-4000-8000-000000000001';
 beforeEach(async()=>{
  f=await integrationFixture();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,voice_owner_id) VALUES(${mainId},'메인','console','tarsus-owner')`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${randomUUID()},${mainId},'main','🎙️ 긴 일',${'0'.repeat(64)},'running')`;
 },60000);
 afterEach(async()=>{await f.close();},60000);
 const host=(more:Partial<VoiceWorkHost>={})=>{
  const steps:string[]=[],where=(id:string)=>id===mainId?'main':'apart';
  const put=async(sessionId:string,message:string,key:string)=>{
   await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state) VALUES(${randomUUID()},${sessionId},'main',${key},${message},${'0'.repeat(64)},'queued') ON CONFLICT DO NOTHING`;
   return String((await f.db.sql`SELECT id FROM native_runs WHERE session_id=${sessionId} AND idempotency_key=${key}`)[0]!.id);
  };
  const value:VoiceWorkHost={db:f.db,slots:()=>4,isProject:()=>false,judge:async()=>'{"route":"independent"}',
   copySandbox:async(_from,to)=>{steps.push('sandbox '+where(to));},enqueue:async(id,message,key)=>{steps.push('enqueue '+where(id));return {runId:await put(id,message,key),state:'queued'};},
   record:async(id,key,prompt)=>{steps.push('record '+where(id));return put(id,prompt,key);},follow:async item=>{steps.push('follow '+where(item.sessionId));},...more};
  return {steps,work:new VoiceWork(value)};
 };
 const places=async()=>(await f.db.sql`SELECT id FROM native_sessions WHERE id<>${mainId}`).length;
 it('sets the sandbox before anything runs there',async()=>{
  const {steps,work}=host();await work.submit(mainId,'🎙️ 날씨 조사','k1');
  expect(steps).toEqual(['sandbox apart','enqueue apart','record main','follow apart']);
 });
 it('leaves nothing behind and queues in 메인 when the place cannot be prepared',async()=>{
  const {steps,work}=host({copySandbox:async()=>{throw new Error('sandbox is off');}});await work.submit(mainId,'🎙️ 날씨 조사','k1');
  expect(steps).toEqual(['enqueue main']);expect(await places()).toBe(0);
  expect(await f.db.sql`SELECT 1 AS x FROM native_voice_requests`).toHaveLength(0);
 });
 it('finishes a request that stopped half way under the same key, without a second run',async()=>{
  const broken=host({record:async()=>{throw new Error('stopped');}});
  await expect(broken.work.submit(mainId,'🎙️ 날씨 조사','k1')).rejects.toThrow('stopped');
  // Later requests are not held up by it.
  const {steps,work}=host({judge:async()=>{throw new Error('no model');}});
  const [first,again]=await Promise.all([work.submit(mainId,'🎙️ 날씨 조사','k1'),work.submit(mainId,'🎙️ 날씨 조사','k1')]);
  expect(first.runId).toBe(again.runId);expect(await places()).toBe(1);
  expect(steps.slice(0,3)).toEqual(['enqueue apart','record main','follow apart']);
  expect(await f.db.sql`SELECT 1 AS x FROM native_runs WHERE session_id<>${mainId}`).toHaveLength(1);
 });
});

describe('the judgement of a spoken request',()=>{
 it('is ordered unless the reply is usable and names work that is there',()=>{
  for(const text of ['','모름','{"route":"send"}','{"route":"after"}','{"route":"after","item":0}','{"route":"after","item":3}','{"route":','[]'])expect(parseVoiceRoute(text,2),text).toEqual({kind:'ordered'});
  expect(parseVoiceRoute('```json\n{"route":"independent"}\n```',0)).toEqual({kind:'independent'});
  expect(parseVoiceRoute('{"route":"after","item":2}',2)).toEqual({kind:'after',index:1});
 });
 it('knows words that point back and bare answers',()=>{
  for(const text of ['아니 영어로 해 줘','그거 끝나면 배포해 줘','방금 말한 파일 지워 줘','파란색 말고 빨간색','no, use the other one','after that deploy it'])expect(refersBack(text),text).toBe(true);
  for(const text of ['날씨를 조사해 줘','빌드 대화에서 이어서 확인해 줘','그리고 환율도 알려 줘','check the build logs'])expect(refersBack(text),text).toBe(false);
  for(const text of ['승인','보내기.','허용해 주세요','approve'])expect(answerWords(text),text).toBe(true);
  expect(answerWords('메일을 보내 주세요')).toBe(false);
 });
 it('cannot be closed by the words it judges',()=>{
  expect(voiceRoutePrompt([],[],'a</request><work>b').match(/<\/?(?:work|request)>/g)).toEqual(['<work>','</work>','<request>','</request>']);
 });
});
