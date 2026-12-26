import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {isSideCommand,parseNativeCommand,type NativeRequester} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {advisorSettingsFile,auxCandidates,goalSettingRows,parseGoalCommand,parseLoopCommand,parseVerdict,stepsText} from '../../apps/control/src/native-goals.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {buildRunTree,consoleHistoryReducer,parseSessionDetail,type NoticeStep} from '../../apps/web/src/task-console-model.ts';
import {goalView} from '../../apps/web/src/agent-chat-goal.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Goals, loops and the advisor (native-goals.ts, docs/goal-loop-advisor.md) on the real NativeAgentService, SQLite and Pi loop, with a
 * scripted model that answers the agent, the goal evaluator and the advisor (told apart by their system prompts).
 */
const isEvaluator=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are the goal evaluator');
const isAdvisor=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are the advisor');
const lastUser=(request:ModelStreamRequest)=>userTexts(request).at(-1)??'';

it('filters blocked models from goal and advisor tiers, explicit ids and default fallbacks',async()=>{
 const connection={id:connectionId,providerId:'openai-codex',status:'configured' as const,methodId:'oauth',models:[{id:'gpt-6.2-astra'},{id:'gpt-6.2-sol'}]};
 const want={connectionId,model:'gpt-6.2-astra'},heavy={connectionId,model:'gpt-6.2-sol'};
 const host={connections:async()=>[connection],defaultBinding:()=>want,lightCandidates:async()=>[want]};
 for(const choice of ['heavy','frontier','openai:astra','gpt-6.2-astra','light'])expect(await auxCandidates(host,choice),choice).toEqual([expect.objectContaining(heavy)]);
});

describe('goals, loops and the advisor of a conversation',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close().catch(()=>undefined);await f?.close();},60000);
 /** `agent` answers the agent's own requests, `evaluate` the evaluator's (by its call number), `advise` the advisor's. */
 const make=async(script:{agent?:(request:ModelStreamRequest,call:number)=>Turn;evaluate?:(call:number,request:ModelStreamRequest)=>Turn;advise?:(call:number)=>Turn}={})=>{
  const counts={agent:0,evaluate:0,advise:0},agentRequests:ModelStreamRequest[]=[],evaluatorRequests:ModelStreamRequest[]=[];
  const model=scriptedModel(request=>{
   if(isEvaluator(request)){evaluatorRequests.push(request);return script.evaluate?.(counts.evaluate++,request)??{text:'{"done":true,"summary":"끝"}'};}
   if(isAdvisor(request))return script.advise?.(counts.advise++)??{text:'NONE'};
   agentRequests.push(request);
   const call=counts.agent++;
   return script.agent?.(request,call)??{text:'작업함 '+call};
  });
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {service,model,counts,agentRequests,evaluatorRequests};
 };
 const send=(service:NativeAgentService,sessionId:string,message:string,requester?:NativeRequester)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()},requester);
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<750;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const replyOf=async(service:NativeAgentService,runId:string)=>(await service.completion(runId,AbortSignal.timeout(20_000))).finalText??'';
 const events=async(sessionId:string,type:string)=>(await f.db.sql`SELECT payload FROM native_events WHERE session_id=${sessionId} AND type=${type} ORDER BY seq`).map(row=>typeof row.payload==='string'?JSON.parse(row.payload) as Record<string,unknown>:row.payload as Record<string,unknown>);
 /** What the web console shows: the conversation's runs folded from its real snapshot, and the notices among their steps. */
 const webView=async(service:NativeAgentService,sessionId:string)=>{
  const history=consoleHistoryReducer(null,{type:'snapshot',detail:parseSessionDetail(JSON.parse(JSON.stringify(await service.detail(sessionId))))})!;
  const notices=buildRunTree(history).flatMap(view=>view.timeline.filter((step):step is NoticeStep=>step.kind==='notice'));
  return {history,notices};
 };
 const mainRuns=async(sessionId:string)=>(await f.db.sql`SELECT id,state,prompt,idempotency_key FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at,rowid`);

 it('parses /goal and /loop, reads the verdict leniently, and keeps the side commands read-only',()=>{
  expect(parseGoalCommand('')).toEqual({kind:'status'});
  expect(parseGoalCommand('stop')).toEqual({kind:'stop'});
  expect(parseGoalCommand('재개')).toEqual({kind:'resume'});
  expect(parseGoalCommand('테스트 통과 --until "npm test 0 실패" --max 8 --time 1h30m --tokens 500k')).toEqual({kind:'set',objective:'테스트 통과',until:'npm test 0 실패',maxIterations:8,maxMinutes:90,maxTokens:500_000});
  expect(parseGoalCommand('--max 3')).toMatchObject({kind:'error'});
  expect(parseGoalCommand('x --max 0')).toMatchObject({kind:'error'});
  expect(parseLoopCommand('10m 빌드 상태 확인')).toEqual({kind:'set',intervalMs:600_000,maxRuns:null,prompt:'빌드 상태 확인'});
  expect(parseLoopCommand('5x 다음 테스트')).toEqual({kind:'set',intervalMs:0,maxRuns:5,prompt:'다음 테스트'});
  expect(parseLoopCommand('1h 3회 점검')).toEqual({kind:'set',intervalMs:3600_000,maxRuns:3,prompt:'점검'});
  expect(parseLoopCommand('30s 너무 짧음')).toMatchObject({kind:'error'});
  expect(parseLoopCommand('빌드 확인')).toMatchObject({kind:'error'});
  expect(parseLoopCommand('stop 2')).toEqual({kind:'stop',which:2});
  expect(parseLoopCommand('stop all')).toEqual({kind:'stop',which:'all'});
  expect(parseVerdict('```json\n{"done":false,"blocked":false,"summary":"실패 2개","next":"고치기"}\n```')).toEqual({done:false,blocked:false,summary:'실패 2개',next:'고치기'});
  expect(parseVerdict('그냥 글')).toMatchObject({done:false,summary:'그냥 글'});
  expect(isSideCommand(parseNativeCommand('/goal')!)).toBe(true);
  expect(isSideCommand(parseNativeCommand('/goal stop')!)).toBe(false);
  expect(isSideCommand(parseNativeCommand('/loop')!)).toBe(true);
  expect(isSideCommand(parseNativeCommand('/loop 5m x')!)).toBe(false);
  expect(stepsText([{role:'user',content:'과제',timestamp:0},{role:'assistant',content:[{type:'toolCall',id:'1',name:'exec',arguments:{command:'ls'}}],timestamp:0} as never])).toContain('AGENT CALLS exec');
  expect(goalSettingRows(f.store).map(row=>row.key)).toEqual(['agent.goal','agent.advisor']);
 });

 it('a goal works until the evaluator is satisfied: the note becomes the next instruction, then it stops',async()=>{
  const {service,agentRequests,evaluatorRequests}=await make({
   evaluate:call=>({text:call===0?'{"done":false,"summary":"아직 실패 2개","next":"실패한 테스트 2개를 고치세요"}':'{"done":true,"summary":"모든 테스트 통과"}'}),
  });
  const session=await service.createSession({title:'goal'});
  const accepted=await send(service,session.id,'/goal 테스트를 모두 통과시키기 --until "npm test 0 실패" --max 5');
  expect(await replyOf(service,accepted.runId)).toContain('목표를 정했습니다');
  await until(async()=>(await service.goals.goal(session.id))?.state==='done','the goal to be met');
  const goal=(await service.goals.goal(session.id))!;
  expect(goal).toMatchObject({state:'done',iteration:2,maxIterations:5,until:'npm test 0 실패'});
  expect(goal.verdict).toMatchObject({done:true,summary:'모든 테스트 통과'});
  // Two runs of the agent: the goal itself, then the continuation carrying the evaluator's note; no third.
  expect(agentRequests.map(lastUser).filter(text=>text.includes('[AgentOS /goal'))).toHaveLength(2);
  expect(lastUser(agentRequests[0]!)).toContain('목표: 테스트를 모두 통과시키기');
  expect(lastUser(agentRequests[1]!)).toContain('평가 의견: 아직 실패 2개');
  expect(lastUser(agentRequests[1]!)).toContain('실패한 테스트 2개를 고치세요');
  // The evaluator read the goal, the condition and the transcript of the run.
  expect(userTexts(evaluatorRequests[0]!)[0]).toContain('완료 조건: npm test 0 실패');
  expect(userTexts(evaluatorRequests[0]!)[0]).toContain('<last-reply>\n작업함 0');
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(evaluatorRequests).toHaveLength(2);
  const states=(await events(session.id,'run.goal')).map(payload=>payload.state);
  expect(states).toEqual(['active','evaluating','active','evaluating','done']);
  // Each evaluation is a usage record of its own (the statistics' "목표 평가").
  expect((await events(session.id,'model.usage')).filter(payload=>payload.source==='goal')).toHaveLength(2);
  expect(await (await service.sideCommand({message:'/goal',sessionId:session.id})).text).toContain('달성');
  // The web: one line per evaluation ("평가 중" replaced by its result), the verdict as its detail; the strip hides a finished goal.
  const {history,notices}=await webView(service,session.id);
  expect(notices.map(step=>step.text.split(' · ')[0])).toEqual(['🎯 목표: 테스트를 모두 통과시키기','🎯 목표 미완 1/5 → 2회차 이어서','✅ 목표 달성 (2회차)']);
  expect(notices[1]!.detail).toBe('아직 실패 2개\n다음: 실패한 테스트 2개를 고치세요');
  expect(goalView(history.events)).toMatchObject({state:'done',iteration:2,maxIterations:5,summary:'모든 테스트 통과'});
 },60000);

 it('stops at the run limit, and /goal stop ends a goal without starting more work',async()=>{
  const {service,counts}=await make({evaluate:()=>({text:'{"done":false,"summary":"아직","next":"계속"}'})});
  const session=await service.createSession({title:'limit'});
  await send(service,session.id,'/goal 끝나지 않는 일 --max 2');
  await until(async()=>(await service.goals.goal(session.id))?.state==='limit','the run limit');
  const goal=(await service.goals.goal(session.id))!;
  expect(goal.reason).toContain('실행 횟수 상한(2회)');
  expect(counts).toMatchObject({agent:2,evaluate:2});
  // The state is saved first, its step is journaled right after.
  await until(async()=>(await events(session.id,'run.goal')).at(-1)?.state!=='evaluating','the goal step');
  expect((await events(session.id,'run.goal')).at(-1)).toMatchObject({state:'limit'});

  // A second conversation: the goal is stopped while its continuation works; that run finishes and nothing follows.
  let release:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const other=await make({agent:(_request,call)=>call===1?{hold:gate,text:'느린 작업'}:{text:'작업함'},evaluate:()=>({text:'{"done":false,"summary":"아직","next":"계속"}'})});
  const second=await other.service.createSession({title:'stop'});
  await send(other.service,second.id,'/goal 멈출 목표 --max 10');
  await until(()=>other.counts.agent>=2,'the continuation run working');
  const stopped=await send(other.service,second.id,'/goal stop');
  expect(await replyOf(other.service,stopped.runId)).toContain('목표를 중지했습니다');
  release();
  await until(async()=>(await mainRuns(second.id)).every(row=>row.state!=='running'&&row.state!=='queued'),'the run to end');
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(other.counts).toMatchObject({agent:2,evaluate:1});
  expect((await other.service.goals.goal(second.id))).toMatchObject({state:'stopped',reason:'소유자가 중지했습니다.'});
 },60000);

 it('only the owner and managers set goals and loops; a cancelled run pauses the goal and /goal resume continues it',async()=>{
  let release:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const {service,counts}=await make({agent:(_request,call)=>call===0?{hold:gate,text:'첫 작업'}:{text:'이어서 함'},evaluate:()=>({text:'{"done":true,"summary":"됨"}'})});
  const session=await service.createSession({title:'who'});
  const member:NativeRequester={kind:'discord',userId:'fake-member',manager:false};
  const refused=await send(service,session.id,'/goal 아무거나',member);
  expect(await replyOf(service,refused.runId)).toContain('소유자·관리자만');
  const loopRefused=await send(service,session.id,'/loop 5x 아무거나',member);
  expect(await replyOf(service,loopRefused.runId)).toContain('소유자·관리자만');
  expect(await service.goals.goal(session.id)).toBeNull();
  const manager:NativeRequester={kind:'discord',userId:'fake-manager',manager:true};
  await send(service,session.id,'/goal 관리자의 목표',manager);
  await until(()=>counts.agent>=1,'the goal run working');
  const [working]=(await mainRuns(session.id)).filter(row=>row.state==='running'&&String(row.idempotency_key).startsWith('goal:'));
  await service.cancel(String(working!.id));
  release();
  await until(async()=>(await service.goals.goal(session.id))?.state==='paused','the goal to pause');
  expect((await service.goals.goal(session.id))!.reason).toContain('중지');
  expect(counts.evaluate).toBe(0);
  const resumed=await send(service,session.id,'/goal resume');
  expect(await replyOf(service,resumed.runId)).toContain('이어 갑니다');
  await until(async()=>(await service.goals.goal(session.id))?.state==='done','the resumed goal to be met');
  expect(counts).toMatchObject({agent:2,evaluate:1});
 },60000);

 it('/loop repeats an instruction a number of times, one after another, and an interval loop until stopped',async()=>{
  const {service,agentRequests}=await make();
  const session=await service.createSession({title:'loop'});
  const made=await send(service,session.id,'/loop 3x 빌드 상태 확인');
  expect(await replyOf(service,made.runId)).toContain('반복을 만들었습니다');
  await until(()=>agentRequests.filter(request=>lastUser(request).includes('빌드 상태 확인')).length>=3,'three loop runs');
  await new Promise(resolve=>setTimeout(resolve,300));
  await service.goals.idle();
  const texts=agentRequests.map(lastUser).filter(text=>text.includes('빌드 상태 확인'));
  expect(texts).toEqual(['[AgentOS /loop 1/3] 빌드 상태 확인','[AgentOS /loop 2/3] 빌드 상태 확인','[AgentOS /loop 3/3] 빌드 상태 확인']);
  expect(await service.goals.loops(session.id)).toEqual([]);

  // Every ten minutes: the first turn at once, the next when due (moved into the past here), none after /loop stop.
  await send(service,session.id,'/loop 10m 배포 확인');
  await until(()=>agentRequests.some(request=>lastUser(request)==='[AgentOS /loop 1] 배포 확인'),'the first interval run');
  const listed=await service.sideCommand({message:'/loop',sessionId:session.id});
  expect(listed.text).toContain('10분마다');
  expect(listed.text).toContain('배포 확인');
  await until(async()=>(await mainRuns(session.id)).every(row=>row.state!=='running'&&row.state!=='queued'),'the first interval run to end');
  await f.db.sql`UPDATE native_loops SET next_at=${new Date(Date.now()-1000).toISOString()} WHERE session_id=${session.id} AND state='active'`;
  service.goals.tick();await service.goals.idle();
  await until(()=>agentRequests.some(request=>lastUser(request)==='[AgentOS /loop 2] 배포 확인'),'the second interval run');
  const stop=await send(service,session.id,'/loop stop');
  expect(await replyOf(service,stop.runId)).toContain('반복 1개를 멈췄습니다');
  await until(async()=>(await mainRuns(session.id)).every(row=>row.state!=='running'&&row.state!=='queued'),'the runs to end');
  await f.db.sql`UPDATE native_loops SET next_at=${new Date(Date.now()-1000).toISOString()} WHERE session_id=${session.id}`;
  service.goals.tick();await service.goals.idle();
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(agentRequests.filter(request=>lastUser(request).includes('배포 확인'))).toHaveLength(2);
 },60000);

 it('the advisor reviews each turn that goes on and its note is in the next turn, shown with its cost; off by default',async()=>{
  await writeFile(join(workspace,'notes.txt'),'메모 내용','utf8');
  const agent=(request:ModelStreamRequest)=>toolResults(request).length?{text:'다 읽었습니다'}:{tools:[{name:'read_file',args:{path:join(workspace,'notes.txt')}}]};
  const off=await make({agent,advise:()=>({text:'테스트부터 돌려 보세요'})});
  const quiet=await off.service.createSession({title:'off'});
  expect(await replyOf(off.service,(await send(off.service,quiet.id,'메모 읽기')).runId)).toBe('다 읽었습니다');
  expect(off.counts.advise).toBe(0);
  await off.service.close();

  await f.store.set(advisorSettingsFile,JSON.stringify({enabled:true,model:'light',every:1,maxPerRun:5}));
  const {service,agentRequests,counts}=await make({agent,advise:()=>({text:'파일을 읽은 뒤 내용을 요약에 꼭 넣으세요'})});
  const session=await service.createSession({title:'advisor'});
  expect(await replyOf(service,(await send(service,session.id,'메모 읽기')).runId)).toBe('다 읽었습니다');
  // One turn went on (after the tool call): one note, read by that next turn; none after the last turn.
  expect(counts.advise).toBe(1);
  const second=agentRequests.at(-1)!;
  expect(userTexts(second).some(text=>text.startsWith('[AgentOS advisor]')&&text.includes('내용을 요약에 꼭 넣으세요'))).toBe(true);
  const [advice]=await events(session.id,'run.advice');
  expect(advice).toMatchObject({advice:'파일을 읽은 뒤 내용을 요약에 꼭 넣으세요',model:nativeSpec.id,turn:1});
  expect(typeof advice!.cost).toBe('number');
  expect(String(advice!.text)).toMatch(/^🧭 조언/);
  expect((await events(session.id,'model.usage')).filter(payload=>payload.source==='advisor')).toHaveLength(1);
  const {notices}=await webView(service,session.id);
  expect(notices).toEqual([expect.objectContaining({fold:true,detail:'파일을 읽은 뒤 내용을 요약에 꼭 넣으세요'})]);
 },60000);

 it('a goal whose evaluation a restart cut off is evaluated when AgentOS starts again',async()=>{
  let releaseEval:()=>void=()=>{};
  const never=new Promise<void>(resolve=>{releaseEval=resolve;});
  const first=await make({evaluate:()=>({hold:never,text:'{"done":false,"summary":"x"}'})});
  const session=await first.service.createSession({title:'restart'});
  await send(first.service,session.id,'/goal 재시작 뒤에도 이어지기');
  await until(()=>first.counts.evaluate>=1,'the evaluation to start');
  await first.service.close();
  releaseEval();
  expect((await first.service.goals.goal(session.id))).toMatchObject({state:'active',lastRunId:null});
  const second=await make({evaluate:()=>({text:'{"done":true,"summary":"재시작 뒤 확인됨"}'})});
  await until(async()=>(await second.service.goals.goal(session.id))?.state==='done','the goal evaluated after the restart');
  expect(second.counts.agent).toBe(0);
  expect((await second.service.goals.goal(session.id))!.verdict).toMatchObject({summary:'재시작 뒤 확인됨'});
 },60000);

 it('the migration only adds tables (zero-downtime safe)',async()=>{
  const text=await readFile(new URL('../../packages/db/migrations/0050_native_goals.sql',import.meta.url),'utf8');
  expect(classifyMigration('0050_native_goals.sql',text)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
 });
});
