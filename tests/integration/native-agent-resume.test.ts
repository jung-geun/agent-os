import {randomUUID} from 'node:crypto';
import {continuePipeline,listPipeline} from '../../apps/control/src/native-task-pipeline.ts';
import Fastify from 'fastify';
import {mkdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelStreamRequest} from '@agent-os/contracts';
import {NativeResumeAccepted} from '@agent-os/contracts/native-resume';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {endedAs,resumePrompt} from '../../apps/control/src/native-resume.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {failureHint} from '../../apps/control/src/native-model-escalation.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';

/** "이어서 진행": a conversation or a sub-agent whose newest run ended without finishing continues in the same session. */
describe('resuming sessions and sub-agents',()=>{
 let f:IntegrationFixture;
 const agents:NativeAgentService[]=[];
 // resume_agent is an optional tool (native-prompt.ts): loaded from the start here, as agent.eagerTools does (a continuation note naming it loads it too).
 beforeEach(async()=>{f=await integrationFixture();await writeEagerTools(f.store,['resume_agent']);await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{for(const agent of agents.splice(0))await agent.close().catch(()=>undefined);await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},
   // These runs are meant to end failed on a provider error: model failover's same-model retries are off (native-failover.ts).
   failover:{retries:0}});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const finish=(agent:NativeAgentService,runId:string)=>agent.completion(runId,AbortSignal.timeout(20_000));
 const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
 const resumedRequest=(request:ModelStreamRequest)=>userTexts(request).some(text=>text.startsWith('[AgentOS] 이전 실행이'));
 const providerError:Turn={fail:{message:'Provider returned an error',code:'provider_error'}};
 const gate=()=>{let open!:()=>void;const hold=new Promise<void>(resolve=>{open=resolve;});return {hold,open};};
 const childRuns=async(sessionId:string)=>(await f.db.sql`SELECT id,state,parent_run_id,prompt FROM native_runs WHERE session_id=${sessionId} ORDER BY created_at,rowid`).map(row=>({id:String(row.id),state:String(row.state),parentRunId:row.parent_run_id===null?null:String(row.parent_run_id),prompt:String(row.prompt)}));
 const subSession=async(mainSessionId:string)=>{const [row]=await f.db.sql`SELECT id FROM native_sessions WHERE parent_session_id=${mainSessionId}`;return String(row!.id);};

 it('words the continuation note by how the run ended',()=>{
  expect(endedAs({state:'failed',error_message:'Provider returned an error'},false)).toBe('실패(Provider returned an error)');
  expect(endedAs({state:'interrupted',error_code:'restart_interrupted'},false)).toBe('중단(Control 재시작)');
  expect(endedAs({state:'cancelled'},false)).toBe('취소');
  expect(endedAs({state:'succeeded'},true)).toBe('확인 대기');
  expect(endedAs({state:'succeeded'},false)).toBeNull();
  expect(resumePrompt('중단')).toMatch(/^\[AgentOS\] 이전 실행이 중단으로 끝났습니다\. 대화 기록의 마지막 상태\(할 일 목록, 마지막 도구 결과\)를 확인하고 이어서 끝내세요\. 끝나지 않았을 수 있는 명령은 다시 확인하세요\.$/);
  expect(resumePrompt('취소','테스트도 돌려')).toContain('로 끝났습니다.');
  expect(resumePrompt('취소','테스트도 돌려')).toMatch(/\n\n소유자 메모: 테스트도 돌려$/);
 });

 it('continues a failed conversation from its transcript with the note; refuses while it works and is idempotent',async()=>{
  const held=gate();
  const model=scriptedModel((request,call)=>{
   if(call===0)return {tools:[{name:'todo_write',args:{todos:[{content:'파일 확인',status:'completed'},{content:'정리',status:'in_progress'}]}}]};
   if(call===1)return providerError;
   if(resumedRequest(request))return {text:'이어서 끝냈습니다',hold:held.hold};
   return {text:'?'};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'실패할 작업'});
  const first=await agent.submit(session.id,{message:'정리 작업을 해 줘',idempotencyKey:'k1'});
  expect(await finish(agent,first.runId)).toMatchObject({state:'failed',errorMessage:'Provider returned an error'});
  const stale='00000000-0000-4000-8000-000000000001';
  await expect(agent.resumeSession(session.id,{expectedRunId:stale})).rejects.toMatchObject({code:'conflict'});
  const resumed=await agent.resumeSession(session.id,{note:'마무리만 해',idempotencyKey:'press-1',expectedRunId:first.runId});
  expect(resumed).toMatchObject({kind:'main',created:true,attached:false,sessionId:session.id});
  expect(resumed.text).toContain('실패(Provider returned an error)');
  await until(()=>model.requests.length===3,'continuation request');
  // A double press (same key, or no key) finds the same run; another request while it works is refused.
  expect(await agent.resumeSession(session.id,{idempotencyKey:'press-1',note:'마무리만 해'})).toMatchObject({runId:resumed.runId,created:false});
  expect(await agent.resumeSession(session.id,{})).toMatchObject({runId:resumed.runId,created:false});
  await expect(agent.resumeSession(session.id,{idempotencyKey:'press-2'})).rejects.toMatchObject({code:'session_busy',status:409});
  held.open();
  expect(await finish(agent,resumed.runId)).toMatchObject({state:'succeeded',finalText:expect.stringMatching(/^이어서 끝냈습니다/)});
  // The continuation saw the earlier request and tool results, then the note.
  const request=model.requests[2]!,texts=userTexts(request);
  expect(texts[0]).toBe('정리 작업을 해 줘');
  expect(texts.at(-1)).toMatch(/^\[AgentOS\] 이전 실행이 실패\(Provider returned an error\)로 끝났습니다\./);
  expect(texts.at(-1)).toContain('소유자 메모: 마무리만 해');
  expect(toolResults(request).map(item=>item.name)).toContain('todo_write');
  // Nothing left to continue once it finished.
  await expect(agent.resumeSession(session.id,{})).rejects.toMatchObject({code:'nothing_to_resume'});
  // /resume from the web composer (a side command): also refused with a reason, as text.
  expect((await agent.sideCommand({message:'/continue',sessionId:session.id})).text).toContain('이어서 진행하지 못했습니다');
 },60000);

 it('tarsus-task-pipeline: resumes an unfinished todo from a normally ended run and deduplicates the selected action',async()=>{
  const model=scriptedModel((request,call)=>call===0?{tools:[{name:'todo_write',args:{todos:[{content:'검토 남음',status:'in_progress'}]}}]}:
   resumedRequest(request)&&call===4?
    {tools:[{name:'todo_write',args:{todos:[{content:'검토 남음',status:'completed'}]}}]}:{text:'확인'});
  const agent=await make(model),session=await agent.createSession({title:'검토'});
  const first=await agent.submit(session.id,{message:'검토해 줘',idempotencyKey:'tarsus-task-first'});
  expect(await finish(agent,first.runId)).toMatchObject({state:'succeeded'});
  const [task]=(await listPipeline(f.db,{q:'검토 남음'})).items;
  expect(task).toMatchObject({kind:'todo',status:'blocked',canContinue:true,runId:first.runId});
  const input={id:task!.id,runId:first.runId,idempotencyKey:randomUUID()};
  await expect(continuePipeline(agent,{...input,runId:randomUUID()})).rejects.toMatchObject({code:'task_changed'});
  const resumed=await continuePipeline(agent,input);
  expect(await continuePipeline(agent,input)).toMatchObject({created:false,runId:resumed.runId});
  expect(await finish(agent,resumed.runId)).toMatchObject({state:'succeeded'});
  expect((await listPipeline(f.db,{status:'done',q:'검토 남음'})).items).toMatchObject([{id:task!.id}]);
 },60_000);

 it('re-attaches a failed sub-agent to its working parent, which collects the result with wait_agent',async()=>{
  const held=gate();
  let mainCalls=0,childCalls=0;
  const model=scriptedModel(request=>{
   if(!isMain(request)){
    childCalls++;
    if(resumedRequest(request))return {text:'하위 결과: 42개 통과'};
    return childCalls===1?{tools:[{name:'list_dir',args:{path:'.'}}]}:providerError;
   }
   mainCalls++;
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'테스트 결과를 모아 줘'}}]};
   const child=/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!;
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:child}}]};
   const resumedId=userTexts(request).map(text=>/새 runId: ([0-9a-f-]{36})/.exec(text)?.[1]).find(Boolean);
   if(!resumedId)return {text:'하위 에이전트를 기다립니다',hold:held.hold};
   const collected=results.filter(item=>item.name==='wait_agent').at(-1)!;
   if(!collected.text.includes(resumedId))return {tools:[{name:'wait_agent',args:{runId:resumedId}}]};
   return {text:'최종: '+collected.text.split('\n')[1]};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'부모'});
  const main=await agent.submit(session.id,{message:'테스트를 맡겨 줘',idempotencyKey:'m1'});
  await until(()=>mainCalls>=3,'parent waiting');
  const sub=await subSession(session.id);
  expect((await childRuns(sub))[0]).toMatchObject({state:'failed',parentRunId:main.runId});
  const resumed=await agent.resumeSession(sub,{note:'남은 것만'});
  expect(resumed).toMatchObject({kind:'child',attached:true,created:true,sessionId:sub});
  expect((await childRuns(sub))[1]).toMatchObject({id:resumed.runId,parentRunId:main.runId});
  held.open();
  expect(await finish(agent,main.runId)).toMatchObject({state:'succeeded',finalText:'최종: 하위 결과: 42개 통과'});
  // The resumed sub-agent started from its own saved transcript: its task, its tool call, then the note.
  const childRequest=model.requests.find(request=>!isMain(request)&&resumedRequest(request))!;
  // A progressive child's task ends with the one-line "FAILED:" hint (agent.modelEscalation, 2026-12-19).
  expect(userTexts(childRequest)[0]).toBe('테스트 결과를 모아 줘'+failureHint);
  expect(userTexts(childRequest).at(-1)).toContain('소유자 메모: 남은 것만');
  expect(toolResults(childRequest).map(item=>item.name)).toContain('list_dir');
  expect(toolNamesOf(childRequest)).not.toContain('resume_agent');
 },60000);

 it('runs a sub-agent on its own when its parent has finished and posts the result to the conversation',async()=>{
  let childCalls=0;
  const model=scriptedModel(request=>{
   if(!isMain(request)){childCalls++;return resumedRequest(request)?{text:'조사 결과: 롤백 36개'}:childCalls===1?{tools:[{name:'list_dir',args:{path:'.'}}]}:providerError;}
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(userTexts(request).at(-1)?.startsWith('다음 질문'))return {text:'받았습니다'};
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'롤백 경로 조사'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'하위 에이전트가 실패했습니다'};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'부모'});
  const main=await agent.submit(session.id,{message:'조사를 맡겨 줘',idempotencyKey:'m1'});
  expect(await finish(agent,main.runId)).toMatchObject({state:'succeeded'});
  const sub=await subSession(session.id);
  // `/resume` typed in the web while viewing the sub-session (a side command) continues that sub-agent.
  const answer=await agent.sideCommand({message:'/resume',sessionId:sub});
  expect(answer.text).toMatch(/^↩️ 하위 에이전트 ".+"을\(를\) 이어서 실행합니다 \(상위 실행이 끝나 따로 실행하고, 끝나면 대화에 결과를 남깁니다\)\.$/);
  const resumed=(await childRuns(sub))[1]!;
  expect(resumed).toMatchObject({parentRunId:main.runId});
  expect(await finish(agent,resumed.id)).toMatchObject({state:'succeeded',finalText:'조사 결과: 롤백 36개'});
  // The result is recorded in the conversation as a notice (no model call) …
  await until(async()=>(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id} AND idempotency_key LIKE 'resume-notice:%' AND state='succeeded'`).length===1,'notice');
  const detail=await agent.detail(session.id);
  const notice=detail.runs.find(run=>run.role==='main'&&run.prompt==='')!;
  expect(notice.finalText).toContain('↩️ 이어서 실행한 하위 에이전트');
  expect(notice.finalText).toContain('조사 결과: 롤백 36개');
  // … and the next run of the conversation reads it.
  const next=await agent.submit(session.id,{message:'다음 질문',idempotencyKey:'m2'});
  await finish(agent,next.runId);
  expect(userTexts(model.requests.at(-1)!).at(-1)).toContain('조사 결과: 롤백 36개');
  // The notice is not the agent's work: resuming the conversation still looks at its last real run (which finished).
  await expect(agent.resumeSession(session.id,{})).rejects.toMatchObject({code:'nothing_to_resume'});
 },60000);

 it('continues a sub-agent a restart interrupted, after the restart',async()=>{
  // The sub-agent listed a folder, then the restart came while it waited for the model: its transcript ends at that tool call.
  const never=gate();
  const script=(request:ModelStreamRequest):Turn=>{
   if(!isMain(request))return resumedRequest(request)?{text:'상태를 다시 확인하고 끝냈습니다'}:toolResults(request).length?{hold:never.hold,text:'never'}:{tools:[{name:'list_dir',args:{path:'.'}}]};
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'오래 걸리는 점검'}}]};
   return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!,timeoutMs:600000}}]};
  };
  const before=scriptedModel(script),first=await make(before);
  const session=await first.createSession({title:'재시작'});
  await first.submit(session.id,{message:'점검을 맡겨 줘',idempotencyKey:'r1'});
  await until(()=>before.requests.filter(request=>!isMain(request)).length===2,'child waiting for the model');
  const sub=await subSession(session.id);
  await first.close();agents.splice(0);
  const after=scriptedModel(script),second=await make(after);
  expect((await childRuns(sub))[0]).toMatchObject({state:expect.stringMatching(/interrupted|cancelled/)});
  const resumed=await second.resumeSession(sub,{});
  expect(resumed).toMatchObject({kind:'child',attached:false});
  expect(await finish(second,resumed.runId)).toMatchObject({state:'succeeded',finalText:'상태를 다시 확인하고 끝냈습니다'});
  const request=after.requests.find(item=>!isMain(item))!;
  expect(userTexts(request)[0]).toBe('오래 걸리는 점검'+failureHint);
  expect(userTexts(request).at(-1)).toMatch(/^\[AgentOS\] 이전 실행이 (중단|취소)/);
  expect(toolResults(request).map(item=>item.name)).toContain('list_dir');
 },60000);

 it('rebuilds the context of a sub-agent that has no saved transcript from its recorded steps',async()=>{
  let childCalls=0;
  const model=scriptedModel(request=>{
   if(!isMain(request)){childCalls++;return resumedRequest(request)?{text:'복원된 맥락으로 끝'}:childCalls===1?{tools:[{name:'todo_write',args:{todos:[{content:'목록 보기',status:'in_progress'}]}},{name:'list_dir',args:{path:'.'}}]}:providerError;}
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'폴더를 살펴 줘'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'끝'};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'옛 하위'});
  await finish(agent,(await agent.submit(session.id,{message:'맡겨',idempotencyKey:'o1'})).runId);
  const sub=await subSession(session.id);
  // A sub-agent from before transcripts were kept for sub-agents.
  await rm(join(f.config.home,'native-agent','sessions',sub+'.json'));
  const resumed=await agent.resumeSession(sub,{});
  expect(await finish(agent,resumed.runId)).toMatchObject({state:'succeeded'});
  const prompt=userTexts(model.requests.find(request=>!isMain(request)&&resumedRequest(request))!);
  expect(prompt).toHaveLength(1);
  expect(prompt[0]).toContain('대화 기록 파일이 없어');
  expect(prompt[0]).toContain('원래 작업:\n폴더를 살펴 줘');
  expect(prompt[0]).toContain('- [in_progress] 목록 보기');
  expect(prompt[0]).toMatch(/- list_dir \(path: \.\) → /);
 },60000);

 it('resume_agent continues only sub-agents of the same conversation, also those of earlier runs',async()=>{
  const failedChildren:Record<string,string>={};
  const model=scriptedModel(request=>{
   if(!isMain(request))return resumedRequest(request)?{text:'이어서 완료'}:providerError;
   const results=toolResults(request),last=userTexts(request).at(-1)??'';
   if(last.startsWith('맡겨')){
    const spawned=results.find(item=>item.name==='spawn_agent');
    if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'하위 작업 '+last}}]};
    if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
    return {text:'실패함'};
   }
   const target=/이어서 (\S+)/.exec(last)?.[1]!;
   // The conversation's transcript also holds the tool results of its earlier runs: only the newest count here.
   const resumed=results.filter(item=>item.name==='resume_agent').at(-1);
   if(!resumed)return {tools:[{name:'resume_agent',args:{runId:failedChildren[target]!}}]};
   const id=/as run ([0-9a-f-]{36})/.exec(resumed.text)?.[1];
   if(!id)return {text:'거절됨: '+resumed.text};
   const waited=results.filter(item=>item.name==='wait_agent').at(-1)!;
   if(!waited.text.includes(id))return {tools:[{name:'wait_agent',args:{runId:id}}]};
   return {text:'결과: '+waited.text};
  });
  const agent=await make(model);
  const a=await agent.createSession({title:'A'}),b=await agent.createSession({title:'B'});
  for(const [session,name] of [[a,'a'],[b,'b']] as const){
   await finish(agent,(await agent.submit(session.id,{message:'맡겨 '+name,idempotencyKey:'s-'+name})).runId);
   failedChildren[name]=(await childRuns(await subSession(session.id)))[0]!.id;
  }
  // B's agent may not touch A's sub-agent.
  const foreign=await agent.submit(b.id,{message:'이어서 a',idempotencyKey:'b2'});
  expect((await finish(agent,foreign.runId)).finalText).toMatch(/^거절됨: .*이 대화의 하위 에이전트가 아닙니다/);
  expect(await childRuns(await subSession(a.id))).toHaveLength(1);
  // A's next run continues the sub-agent its earlier run started; the new run is its child, so wait_agent collects it.
  const own=await agent.submit(a.id,{message:'이어서 a',idempotencyKey:'a2'});
  expect((await finish(agent,own.runId)).finalText).toContain('이어서 완료');
  const runs=await childRuns(await subSession(a.id));
  expect(runs).toHaveLength(2);
  expect(runs[1]).toMatchObject({state:'succeeded',parentRunId:own.runId});
 },60000);

 it('after an upgrade restart the continuation names the stopped sub-agents with their runIds and points to resume_agent',async()=>{
  const seed=await make(scriptedModel(()=>({text:'unused'})));
  const session=await seed.createSession({title:'업그레이드'});
  await seed.close();agents.splice(0);
  await f.store.set('native-agent-resume.json',JSON.stringify({upgradeId:'22222222-0000-0000-0000-000000000000',kind:'upgrade',at:new Date().toISOString(),runs:[{runId:'33333333-0000-4000-8000-000000000000',sessionId:session.id,startedAt:null,children:[{title:'롤백 조사',state:'cancelled',runId:'44444444-0000-4000-8000-000000000000'}]}],queued:[]}));
  const model=scriptedModel(()=>({text:'이어서 진행'}));
  const agent=await make(model);
  const [resumed]=await agent.resumeAfterRestart('succeeded');
  await finish(agent,resumed!.runId);
  const prompt=userTexts(model.requests[0]!).at(-1)!;
  expect(prompt).toContain('resume_agent');
  expect(prompt).toContain('롤백 조사(cancelled, runId 44444444-0000-4000-8000-000000000000)');
  expect(toolNamesOf(model.requests[0]!)).toContain('resume_agent');
 },60000);

 it('POST /api/native-agent/sessions/:id/resume is the owner\'s and answers 202, then 409 with a message',async()=>{
  const model=scriptedModel((request,call)=>call===0?providerError:{text:'route resumed'});
  const agent=await make(model);
  let signedIn=false;
  const app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  registerNativeAgentRoutes(app,{agent,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  try{
   const session=await agent.createSession({title:'route'});
   await finish(agent,(await agent.submit(session.id,{message:'해 줘',idempotencyKey:'r'})).runId);
   const post=(body:unknown)=>app.inject({method:'POST',url:'/api/native-agent/sessions/'+session.id+'/resume',payload:body as Record<string,unknown>});
   expect((await post({})).statusCode).toBe(401);
   signedIn=true;
   expect((await post({note:'x'.repeat(2001)})).statusCode).toBe(422);
   const accepted=await post({note:'route note',idempotencyKey:'web-1'});
   expect(accepted.statusCode).toBe(202);
   const body=NativeResumeAccepted.parse(accepted.json());
   expect(body).toMatchObject({kind:'main',created:true});
   expect(await finish(agent,body.runId)).toMatchObject({state:'succeeded',finalText:'route resumed'});
   const refused=await post({});
   expect(refused.statusCode).toBe(409);
   expect(refused.json()).toMatchObject({error:{code:'nothing_to_resume',message:expect.stringContaining('정상적으로 끝나')}});
  }finally{await app.close();}
 },60000);

 it('the route is the owner\'s: refused while a sub-agent works, idempotent under a double press',async()=>{
  const held=gate();
  let childCalls=0;
  const model=scriptedModel(request=>{
   if(!isMain(request)){childCalls++;return resumedRequest(request)?{text:'다시 끝',hold:held.hold}:childCalls===1?{tools:[{name:'list_dir',args:{path:'.'}}]}:providerError;}
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'coding',task:'고쳐 줘',cwd:'.'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'끝'};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'C'});
  await finish(agent,(await agent.submit(session.id,{message:'맡겨',idempotencyKey:'c1'})).runId);
  const sub=await subSession(session.id);
  // Two presses at once start one run.
  const [one,two]=await Promise.all([agent.resumeSession(sub,{idempotencyKey:'x'}),agent.resumeSession(sub,{idempotencyKey:'x'})]);
  expect(one.runId).toBe(two.runId);
  expect([one.created,two.created].sort()).toEqual([false,true]);
  await expect(agent.resumeSession(sub,{idempotencyKey:'y'})).rejects.toMatchObject({code:'session_busy'});
  held.open();
  expect(await finish(agent,one.runId)).toMatchObject({state:'succeeded'});
  // The same model as before (its run row names it).
  expect((await childRuns(sub)).map(run=>run.state)).toEqual(['failed','succeeded']);
  await expect(agent.resumeSession(sub,{})).rejects.toMatchObject({code:'nothing_to_resume'});
 },60000);
});
