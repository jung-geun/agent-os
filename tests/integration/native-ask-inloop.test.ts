import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeQuestion} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {askUserText,askWaitLimits,askWaitSettingRows,readAskWaitMinutes,waitsInRun} from '../../apps/control/src/native-ask.ts';
import {chatAnswersFile} from '../../apps/control/src/native-chat-answer.ts';
import {confirmAnswer,confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * ask_user waits for its answer inside the call (native-agent.ts askInRun), like Claude Code's AskUserQuestion: the answer is the
 * call's tool result and the run goes on in the same turn. wait:false (and poll/survey by default) keeps the earlier asynchronous
 * form; a confirmation card offers 중단, which cancels the run.
 */
describe('ask_user waits in the run',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();safety.reset();},60000);
 async function make(model:ReturnType<typeof scriptedModel>,options:{askWaitMs?:number;taintConfirmMs?:number}={}){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},...options});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const questionEvents=async(service:NativeAgentService,sessionId:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='run.question');
 const toolEvents=async(service:NativeAgentService,sessionId:string,name:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='tool.result'&&event.payload.name===name).map(event=>event.payload);
 const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');

 it('(a) waits for the answer and returns it as the result of the call; the same run goes on',async()=>{
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(!results.length)return {text:'하나 정할게요.',tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'single',options:[{label:'스테이징'},{label:'운영'}]}}]};
   return {text:'받은 결과: '+results.at(-1)!.text};
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'배포해줘');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  // The run waits in the call: no second model request yet, and the run is still working.
  await new Promise(resolve=>setTimeout(resolve,150));
  expect(model.requests).toHaveLength(1);
  expect((await service.detail(session.id)).runs[0]!.state).toBe('running');
  const [ask]=service.questions.open(session.id);
  const answer=await send(service,session.id,'질문: 배포 대상은?\n답변: 운영\n답한 사람: 캐서린');
  expect(answer).toMatchObject({runId:accepted.runId,steered:true});
  const result=await finish(service,accepted.runId);
  expect(result).toMatchObject({state:'succeeded',ask:null,question:null});
  expect(result.finalText).toContain('Question '+ask!.id+' ("배포 대상은?") was answered');
  expect(result.finalText).toContain('답변: 운영');
  expect(result.finalText).toContain('답한 사람: 캐서린');
  expect(result.finalText).not.toContain('답을 기다리는 질문');
  // One run, two model requests; the answer was the call's result, not a separate "[AgentOS] 질문 … 답이 왔습니다" message.
  expect((await service.detail(session.id)).runs).toHaveLength(1);
  expect(model.requests).toHaveLength(2);
  expect(toolResults(model.requests[1]!).at(-1)).toMatchObject({name:'ask_user'});
  expect(model.requests.flatMap(request=>userTexts(request)).some(text=>text.includes('에 답이 왔습니다'))).toBe(false);
  expect((await questionEvents(service,session.id)).map(event=>event.payload)).toEqual([
   expect.objectContaining({askId:ask!.id,state:'asked'}),
   expect.objectContaining({askId:ask!.id,state:'answered',delivered:'run',intoRunId:accepted.runId}),
  ]);
  // The description names the limit; the tool reads agent.askWaitMinutes.
  const tool=(model.requests[0]!.context as {tools:{name:string;description:string}[]}).tools.find(item=>item.name==='ask_user')!;
  expect(tool.description).toContain('no answer in '+askWaitLimits.defaultMinutes+' minutes');
 });

 it('(b) returns "no answer yet" at the limit with the question open; an answer after the run ended starts a new run',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('답변:'))return {text:'이어서 진행: '+last};
   if(call===0)return {tools:[{name:'ask_user',args:{question:'로그 보관 기간은?',kind:'text'}}]};
   return {text:'대기 결과: '+toolResults(request).at(-1)!.text};
  });
  const service=await make(model,{askWaitMs:300}),session=await service.createSession({});
  const first=await finish(service,(await send(service,session.id,'정리해줘')).runId);
  expect(first.state).toBe('succeeded');
  const [open]=service.questions.open(session.id);
  expect(open).toBeDefined();
  expect(first.finalText).toContain('[AgentOS] 아직 답 없음: 질문 '+open!.id);
  expect(first.finalText).toContain('질문은 열려 있습니다');
  expect(first.finalText).toContain('⏳ 답을 기다리는 질문 1개');
  expect((await toolEvents(service,session.id,'ask_user'))[0]).toMatchObject({isError:false});
  const next=await send(service,session.id,'질문: 로그 보관 기간은?\n답변: 30일');
  expect(next.steered).toBeUndefined();
  const second=await finish(service,next.runId);
  expect(second.finalText).toContain('답변: 30일');
  expect(second.finalText).toContain('이 메시지는 질문 '+open!.id);
  expect((await questionEvents(service,session.id)).at(-1)!.payload).toMatchObject({askId:open!.id,state:'answered',delivered:'next'});
  expect(service.questions.open(session.id)).toHaveLength(0);
 });

 it('caps ask_wait, leaves the question open, and delivers a later answer in the next run',async()=>{
  await f.store.set('native-foreground-budget.txt','1');const model=scriptedModel((r,call):Turn=>{
   if(!call)return {tools:[{name:'ask_user',args:{question:'fake question?',kind:'text',wait:false}}]};
   if(call===1)return {tools:[{name:'ask_wait',args:{timeoutMs:60000}}]};
   return {text:call===2?toolResults(r).at(-1)!.text:userTexts(r).at(-1)!};
  });const service=await make(model),s=await service.createSession({});
  expect((await finish(service,(await send(service,s.id,'fake ask')).runId)).finalText).toContain('No answer yet');expect(service.questions.open(s.id)).toHaveLength(1);
  const next=await send(service,s.id,'질문: fake question?\n답변: fake reply');expect((await finish(service,next.runId)).finalText).toContain('fake reply');expect(service.questions.open(s.id)).toHaveLength(0);
 },10000);
 it('(c) asks while a child works: nothing is refused and the child is not cancelled',async()=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  let childId='';
  const model=scriptedModel((request):Turn=>{
   if(isChild(request))return {hold:held,text:'child done'};
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'오래 걸리는 조사'}}]};
   if(results.length===1){childId=/[0-9a-f]{8}-[0-9a-f-]{27}/.exec(results[0]!.text)![0];return {tools:[{name:'ask_user',args:{question:'조사 범위는?',kind:'text',wait:true}}]};}
   if(results.length===2)return {tools:[{name:'wait_agent',args:{runId:childId,timeoutMs:20000}}]};
   return {text:'끝: '+results.at(-1)!.text.slice(0,200)};
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'조사해줘');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  const child=(await service.detail(session.id)).runs.find(run=>run.role==='task');
  expect(child?.state).toBe('running');
  await send(service,session.id,'질문: 조사 범위는?\n답변: 최근 1년');
  release();
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  const asked=await toolEvents(service,session.id,'ask_user');
  expect(asked).toEqual([expect.objectContaining({isError:false,summary:expect.stringContaining('답변: 최근 1년')})]);
  const after=(await service.detail(session.id)).runs.find(run=>run.role==='task')!;
  expect(after.state).toBe('succeeded');
  expect(result.finalText).toContain('child done');
 });

 it('(d) two questions in one turn wait each for their own answer',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'첫째 질문?',kind:'text'}},{name:'ask_user',args:{question:'둘째 질문?',kind:'text'}},{name:'list_dir',args:{path:'.'}}]};
   return {text:toolResults(request).map(item=>item.name+': '+item.text).join('\n---\n')};
  });
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'두 개 물어봐');
  await until(()=>service.questions.open(session.id).length===2,'both questions');
  await send(service,session.id,'질문: 둘째 질문?\n답변: 나중 답');
  await until(()=>service.questions.open(session.id).length===1,'the second answer');
  expect(model.requests).toHaveLength(1);
  await send(service,session.id,'질문: 첫째 질문?\n답변: 먼저 답');
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  const results=toolResults(model.requests[1]!).filter(item=>item.name==='ask_user');
  expect(results).toHaveLength(2);
  expect(results.find(item=>item.text.includes('"첫째 질문?"'))!.text).toContain('답변: 먼저 답');
  expect(results.find(item=>item.text.includes('"둘째 질문?"'))!.text).toContain('답변: 나중 답');
  expect(toolResults(model.requests[1]!).some(item=>item.name==='list_dir')).toBe(true);
 });

 it('a user message that is no answer ends the wait at once; the question stays open and the message is read next (agent.chatAnswersQuestions off)',async()=>{
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'ask_user',args:{question:'어느 서버?',kind:'text'}}]}:{text:'결과: '+toolResults(request).at(-1)!.text+' / 마지막 메시지: '+userTexts(request).at(-1)});
  const service=await make(model),session=await service.createSession({});
  // A plain message is no answer with agent.chatAnswersQuestions off (on, it answers the question: native-chat-answer.test.ts).
  await f.store.set(chatAnswersFile,JSON.stringify({enabled:false}));
  const accepted=await send(service,session.id,'물어보고 해');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  expect((await send(service,session.id,'질문은 됐고 다른 거 먼저')).steered).toBe(true);
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('No answer yet to question q-');
  expect(result.finalText).toContain('마지막 메시지: 질문은 됐고 다른 거 먼저');
  expect(service.questions.open(session.id)).toHaveLength(1);
 });

 it('(e) wait:false returns the id at once as before, and a poll does not wait by default',async()=>{
  expect(waitsInRun({kind:'text'})).toBe(true);
  expect(waitsInRun({kind:'single',wait:true})).toBe(true);
  expect(waitsInRun({kind:'single',wait:false})).toBe(false);
  expect(waitsInRun({kind:'poll'})).toBe(false);
  expect(waitsInRun({kind:'survey'})).toBe(false);
  expect(waitsInRun({kind:'poll',wait:true})).toBe(true);
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'ask_user',args:{question:'비동기 질문?',kind:'text',wait:false}},{name:'ask_user',args:{question:'점심 메뉴',kind:'poll',options:[{label:'국수'},{label:'밥'}]}}]};
   return {text:toolResults(request).map(item=>item.text).join('\n---\n')};
  });
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'물어봐')).runId);
  expect(result.state).toBe('succeeded');
  expect(model.requests).toHaveLength(2);
  const texts=toolResults(model.requests[1]!).map(item=>item.text);
  expect(texts.every(text=>/Question q-[0-9a-f]{6} is shown to the owner; your run goes on/.test(text))).toBe(true);
  expect(service.questions.open(session.id)).toHaveLength(2);
  expect(result.finalText).toContain('⏳ 답을 기다리는 질문 2개');
 });

 it('(f) /stop while a question waits ends the wait at once and cancels the run',async()=>{
  const model=scriptedModel(():Turn=>({tools:[{name:'ask_user',args:{question:'아무도 답하지 않는 질문',kind:'text'}}]}));
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'물어봐');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  const started=Date.now();
  await service.cancel(accepted.runId);
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('cancelled');
  expect(Date.now()-started).toBeLessThan(5000);
  expect(model.requests).toHaveLength(1);
 });

 it('tarsus: an unanswered confirmation card stays open after its run; a later approval wakes the conversation and runs the call once',async()=>{
  const target=join(workspace,'late.txt');
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request),last=userTexts(request).at(-1)??'';
   const wrote=results.filter(item=>!item.text.includes('not run yet'));
   if(last.includes('승인되었습니다')&&!wrote.length||!results.length)return {tools:[{name:'write_file',args:{path:target,content:'x'}}]};
   return {text:'끝: '+results.at(-1)!.text.slice(0,80)};
  });
  const service=await make(model,{taintConfirmMs:200});
  const session=await service.createSession({title:'late'});
  await service.setSessionPermissionMode(session.id,{mode:'manual'});
  const run=await send(service,session.id,'써줘'),done=await finish(service,run.runId);
  expect(done.state).toBe('succeeded');expect(done.finalText).toContain('답을 기다리는 질문 1개');
  await expect(readFile(target,'utf8')).rejects.toThrow();
  const events=await questionEvents(service,session.id),asked=events.filter(event=>event.payload.state==='asked');
  expect(asked).toHaveLength(1);expect(events.some(event=>event.payload.state==='closed')).toBe(false);
  const question=asked[0]!.payload.ask as NativeQuestion;
  await send(service,session.id,'질문: '+question.question+'\n답변: 한 번 허용');
  await until(async()=>(await readFile(target,'utf8').catch(()=>''))==='x','the approved call');
  expect((await questionEvents(service,session.id)).filter(event=>event.payload.state==='asked')).toHaveLength(1);
 },90_000);

 it('(g) 중단 on a confirmation card does not run the call and cancels the run; 거절 with a reason tells the agent and goes on',async()=>{
  // The card and its answer.
  const card=confirmQuestion('파일을 쓸까요?','call-x',null,null);
  expect(card.options!.map(option=>option.label)).toEqual(['한 번 허용','거절','중단']);
  expect(confirmAnswer('질문: x\n답변: 중단\n답한 사람: 캐서린')).toEqual({choice:'abort',by:'캐서린'});
  const target=join(workspace,'abort.txt'),other=join(workspace,'refuse.txt');
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request),last=userTexts(request).at(-1)??'';
   const path=last.includes('거절')?other:target;
   if(!results.length)return {tools:[{name:'write_file',args:{path,content:'x'}}]};
   return {text:'결과: '+results.at(-1)!.text};
  });
  const service=await make(model,{taintConfirmMs:20_000});
  const asked=async(sessionId:string)=>{let found:NativeQuestion|undefined;await until(async()=>{found=(await questionEvents(service,sessionId)).find(event=>event.payload.state==='asked')?.payload.ask as NativeQuestion|undefined;return !!found;},'the card');return found!;};
  const aborted=await service.createSession({title:'abort'});
  await service.setSessionPermissionMode(aborted.id,{mode:'manual'});
  const run=await send(service,aborted.id,'써줘');
  const question=await asked(aborted.id);
  expect(question.options!.map(option=>option.label)).toContain('중단');
  await send(service,aborted.id,'질문: '+question.question+'\n답변: 중단');
  const result=await finish(service,run.runId);
  expect(result.state).toBe('cancelled');
  await expect(readFile(target,'utf8')).rejects.toThrow();
  const states=(await service.detail(aborted.id)).events.filter(event=>event.type==='safety.taint_confirm').map(event=>event.payload);
  expect(states.at(-1)).toMatchObject({state:'aborted',choice:'abort'});
  // 거절 with a typed reason: the call does not run, the reason is its result, and the run goes on to its answer.
  const refused=await service.createSession({title:'refuse'});
  await service.setSessionPermissionMode(refused.id,{mode:'manual'});
  const second=await send(service,refused.id,'거절 테스트로 써줘');
  const card2=await asked(refused.id);
  await send(service,refused.id,'질문: '+card2.question+'\n답변: 다른 폴더에 써');
  const done=await finish(service,second.runId);
  expect(done.state).toBe('succeeded');
  expect(done.finalText).toContain('다른 폴더에 써');
  await expect(readFile(other,'utf8')).rejects.toThrow();
 },60000);

 it('(h) a question waiting when Control stopped stays open, and its answer starts a new run',async()=>{
  const model=scriptedModel((request):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('답변:'))return {text:'재시작 뒤 이어서: '+last};
   return {tools:[{name:'ask_user',args:{question:'어느 리전?',kind:'text'}}]};
  });
  const first=await make(model),session=await first.createSession({});
  const accepted=await send(first,session.id,'배포해줘');
  await until(()=>first.questions.open(session.id).length===1,'the question');
  const [ask]=first.questions.open(session.id);
  // Control stops (a restart): the run ends interrupted, the question was only in the stopped process's memory.
  await first.close();services.splice(services.indexOf(first),1);
  expect((await finish(first,accepted.runId)).state).toBe('interrupted');
  const second=await make(model);
  expect(second.questions.open(session.id).map(item=>item.id)).toEqual([ask!.id]);
  const next=await send(second,session.id,'질문: 어느 리전?\n답변: 서울');
  expect(next.steered).toBeUndefined();
  const result=await finish(second,next.runId);
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('답변: 서울');
  expect(result.finalText).toContain('이 메시지는 질문 '+ask!.id);
  expect((await questionEvents(second,session.id)).at(-1)!.payload).toMatchObject({askId:ask!.id,state:'answered',delivered:'next'});
  // A confirmation card a crash left open (no "closed" in the journal) is closed at the next start, so a late answer starts nothing.
  const card=confirmQuestion('명령을 실행할까요?','call-crash',null,{tool:'exec',input:'ls'});
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${session.id},${accepted.runId},'run.question',${JSON.stringify({askId:'q-c0ffee',state:'asked',toolCallId:'call-crash',ask:card})})`;
  await second.close();services.splice(services.indexOf(second),1);
  const third=await make(model);
  expect(third.questions.open(session.id)).toHaveLength(0);
  expect((await questionEvents(third,session.id)).at(-1)!.payload).toMatchObject({askId:'q-c0ffee',state:'closed',note:expect.stringContaining('재시작')});
  await expect(send(third,session.id,'질문: '+card.question+'\n답변: 한 번 허용')).rejects.toMatchObject({code:'question_closed'});
 });

 it('(i) agent.askWaitMinutes: default 15, 1-120 minutes, read by the next run',async()=>{
  const [row]=askWaitSettingRows(f.store);
  expect(row!.key).toBe('agent.askWaitMinutes');
  expect(row!.who).toBe('manager');
  expect(await row!.read()).toBe(15);
  expect(row!.parse('30')).toBe(30);expect(row!.parse('5분')).toBe(5);expect(row!.parse(120)).toBe(120);
  for(const bad of [0,121,1.5,'x',null])expect(()=>row!.parse(bad)).toThrow(/1~120/);
  await row!.write(5);
  expect(await readAskWaitMinutes(f.store)).toBe(5);
  expect(askUserText(5)).toContain('no answer in 5 minutes');
  const model=scriptedModel(():Turn=>({text:'ok'}));
  const service=await make(model),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'안녕')).runId);
  const tool=(model.requests[0]!.context as {tools:{name:string;description:string}[]}).tools.find(item=>item.name==='ask_user')!;
  expect(tool.description).toContain('no answer in 5 minutes');
  // The agentos_settings catalogue has it (a manager may change it).
  const settings=installAgentOSSettings(service,{agent:service,store:f.store,audit:async()=>{}} as unknown as Parameters<typeof installAgentOSSettings>[1]);
  const shown=await settings.get('agent.askWaitMinutes');
  expect(shown).toContain('agent.askWaitMinutes');
  expect(shown).toContain('5');
  expect(await settings.list()).toContain('agent.askWaitMinutes');
 });
});
