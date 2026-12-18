import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeAskedRun} from '../../apps/control/src/native-channel.ts';
import {answeredQuestion,asyncLimits,mayAnswer} from '../../apps/control/src/native-async.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

// ask_user wait:false (the asynchronous form; by default ask_user waits in the run, native-ask-inloop.test.ts): the run goes on, the answer is put into it between steps (or starts the next run once it ended).
describe('native agent questions that do not wait',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(model:ReturnType<typeof scriptedModel>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const gate=()=>{let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});return {hold,release};};
 const questionEvents=async(service:NativeAgentService,sessionId:string)=>(await service.detail(sessionId)).events.filter(event=>event.type==='run.question');
 const askId=(text:string)=>/Question (q-[0-9a-f]{6})/.exec(text)?.[1];

 it('reads the answer line of every answer form',()=>{
  expect(answeredQuestion('질문: 배포 대상은?\n답변: 운영')).toBe('배포 대상은?');
  expect(answeredQuestion('[채팅에서 직전 질문에 버튼 대신 직접 답한 메시지일 수 있습니다]\n질문: 이름은?\n\n메시지: 철수')).toBe('이름은?');
  expect(answeredQuestion('[투표 결과] 질문: 점심 메뉴\n참여 3명')).toBe('점심 메뉴');
  expect(answeredQuestion('질문: 📊 점심 메뉴\n답변: 국수')).toBe('점심 메뉴');
  expect(answeredQuestion('그냥 메시지')).toBeNull();
  const ask={question:{question:'q',kind:'text' as const},requester:{kind:'discord' as const,userId:'u1',manager:false}};
  expect(mayAnswer(ask,{kind:'owner'})).toBe(true);
  expect(mayAnswer(ask,{kind:'discord',userId:'u1',manager:false})).toBe(true);
  expect(mayAnswer(ask,{kind:'discord',userId:'u2',manager:true})).toBe(false);
  expect(mayAnswer({...ask,question:{...ask.question,audience:'everyone'}},{kind:'discord',userId:'u2',manager:false})).toBe(true);
  expect(mayAnswer({...ask,requester:{kind:'owner'}},{kind:'telegram',userId:'x',manager:false})).toBe(true);
 });

 it('goes on beside other tools after asking, and puts the answer into the working run',async()=>{
  const held=gate();
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {text:'물어보고 계속 볼게요.',tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'single',options:[{label:'스테이징'},{label:'운영'}],wait:false}},{name:'list_dir',args:{path:'.'}}]};
   if(call===1)return {hold:held.hold,tools:[{name:'list_dir',args:{path:'.'}}]};
   return {text:'끝: '+userTexts(request).at(-1)};
  });
  const service=await make(model),session=await service.createSession({});
  const asked:NativeAskedRun[]=[];service.onAsked(item=>asked.push(item));
  const accepted=await send(service,session.id,'배포 준비해줘');
  await until(()=>model.requests.length>=2,'the second model request');
  // Both calls of the first turn ran, and the question did not end the run.
  const results=toolResults(model.requests[1]!);
  expect(results.map(item=>item.name).sort()).toEqual(['ask_user','list_dir']);
  const id=askId(results.find(item=>item.name==='ask_user')!.text)!;
  expect(id).toMatch(/^q-/);
  expect(service.questions.open(session.id).map(ask=>ask.id)).toEqual([id]);
  // Channels hear of the question at once, with its id.
  await until(()=>asked.length===1,'the channel notice');
  expect(asked[0]).toMatchObject({runId:accepted.runId,askId:id,ask:{question:'배포 대상은?'}});
  const answer=await send(service,session.id,'질문: 배포 대상은?\n답변: 스테이징');
  expect(answer).toMatchObject({runId:accepted.runId,steered:true});
  held.release();
  const result=await finish(service,accepted.runId);
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toContain('[AgentOS] 질문 '+id+'에 답이 왔습니다');
  expect(result.finalText).toContain('답변: 스테이징');
  expect(result.finalText).not.toContain('답을 기다리는 질문');
  expect(result.ask??null).toBeNull();
  expect(service.questions.open(session.id)).toHaveLength(0);
  expect((await questionEvents(service,session.id)).map(event=>event.payload)).toEqual([
   expect.objectContaining({askId:id,state:'asked',ask:expect.objectContaining({question:'배포 대상은?'})}),
   expect.objectContaining({askId:id,state:'answered',delivered:'run',intoRunId:accepted.runId}),
  ]);
 });

 it('ends with the question still waiting, and the later answer starts the next run with its id',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('답변:'))return {text:'이어서 진행: '+last};
   return call===0?{tools:[{name:'ask_user',args:{question:'로그 보관 기간은?',kind:'text',wait:false}}]}:{text:'답과 무관한 부분은 끝냈습니다.'};
  });
  const service=await make(model),session=await service.createSession({});
  const first=await finish(service,(await send(service,session.id,'정리해줘')).runId);
  expect(first.state).toBe('succeeded');
  expect(first.finalText).toContain('답과 무관한 부분은 끝냈습니다.');
  expect(first.finalText).toContain('⏳ 답을 기다리는 질문 1개 — 웹 질문함이나 위 카드에서 답하세요');
  // One short line, never the questions' text.
  expect(first.finalText).not.toContain('로그 보관 기간은?');
  expect(model.requests).toHaveLength(2);
  const [open]=service.questions.open(session.id);
  const next=await send(service,session.id,'질문: 로그 보관 기간은?\n답변: 30일');
  expect(next.steered).toBeUndefined();
  const second=await finish(service,next.runId);
  expect(second.finalText).toContain('답변: 30일');
  expect(second.finalText).toContain('이 메시지는 질문 '+open!.id);
  expect(second.finalText).toContain('"로그 보관 기간은?"');
  expect((await questionEvents(service,session.id)).at(-1)!.payload).toMatchObject({askId:open!.id,state:'answered',delivered:'next'});
  // The web shows the run's final text, the waiting line included, in place of the agent's last message.
  expect((await service.detail(session.id)).runs.find(run=>run.id!==next.runId)!.finalText).toContain('⏳ 답을 기다리는 질문');
 });

 it('takes the answer only from the requester of a chat-started run; another user is told and the question keeps waiting',async()=>{
  const held=gate();
  const model=scriptedModel((request,call):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(last.includes('에 답이 왔습니다'))return {text:'받았습니다'};
   if(call===0)return {tools:[{name:'ask_user',args:{question:'어느 리전?',kind:'text',wait:false}}]};
   if(call===1)return {hold:held.hold,tools:[{name:'list_dir',args:{path:'.'}}]};
   return {tools:[{name:'list_dir',args:{path:'.'}}]};
  });
  const service=await make(model);
  const external=(userId:string,message:string)=>service.submitExternal({channel:'discord',externalRef:'chan-1',title:'t',message,idempotencyKey:randomUUID(),sender:userId,origin:{kind:'guild',channelId:'chan-1',userId}});
  const started=await external('u1','리전 정해서 배포해줘');
  await until(()=>model.requests.length>=2,'the held request');
  const sessionId=(await service.listSessions()).items[0]!.id;
  const intruder=await external('u2','질문: 어느 리전?\n답변: 미국');
  expect(intruder).toMatchObject({runId:started.runId,steered:true});
  expect(service.questions.open(sessionId)).toHaveLength(1);
  const owner=await external('u1','질문: 어느 리전?\n답변: 서울');
  expect(owner.steered).toBe(true);
  held.release();
  const result=await finish(service,started.runId);
  expect(result.finalText).toBe('받았습니다');
  const texts=model.requests.flatMap(request=>userTexts(request));
  expect(texts.some(text=>text.includes('답변: 미국')&&text.includes('답으로 받지 않았습니다'))).toBe(true);
  expect(texts.some(text=>text.includes('에 답이 왔습니다')&&text.includes('답변: 서울'))).toBe(true);
  expect(texts.some(text=>text.includes('에 답이 왔습니다')&&text.includes('답변: 미국'))).toBe(false);
  expect(service.questions.open(sessionId)).toHaveLength(0);
  const states=(await questionEvents(service,sessionId)).map(event=>event.payload.state);
  expect(states).toEqual(['asked','refused','answered']);
 });

 it('keeps at most five questions waiting and does not ask the same one twice',async()=>{
  const questions=Array.from({length:asyncLimits.openQuestions+1},(_,index)=>({name:'ask_user',args:{question:'질문 '+index+'?',kind:'text',wait:false}}));
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[...questions,{name:'ask_user',args:{question:'질문 0?',kind:'text',wait:false}}]}:{text:'다 물어봤습니다'});
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'여러 개 물어봐')).runId);
  const results=(await service.detail(session.id)).events.filter(event=>event.type==='tool.result'&&event.payload.name==='ask_user').map(event=>event.payload);
  expect(results.filter(item=>item.isError)).toHaveLength(1);
  expect(results.find(item=>item.isError)!.summary).toContain('Already '+asyncLimits.openQuestions+' questions');
  expect(results.filter(item=>String(item.summary).includes('already waiting'))).toHaveLength(1);
  expect(service.questions.open(session.id)).toHaveLength(asyncLimits.openQuestions);
  expect(result.finalText).toContain('⏳ 답을 기다리는 질문 '+asyncLimits.openQuestions+'개');
 });

 it('finds the conversation an automation ran in (its run.queued requester), for the automation engine to keep one conversation',async()=>{
  const model=scriptedModel(():Turn=>({text:'확인함'}));
  const service=await make(model);
  const automationId=randomUUID(),other=randomUUID();
  expect(await service.automationSession(automationId)).toBeNull();
  const first=await service.createSession({title:'모니터'}),second=await service.createSession({title:'다른 자동화'});
  await finish(service,(await service.submit(first.id,{message:'확인',idempotencyKey:'automation:'+randomUUID()},{kind:'automation',id:automationId})).runId);
  await finish(service,(await service.submit(second.id,{message:'확인',idempotencyKey:'automation:'+randomUUID()},{kind:'automation',id:other})).runId);
  await finish(service,(await send(service,first.id,'소유자 메시지')).runId);
  expect(await service.automationSession(automationId)).toBe(first.id);
  expect(await service.automationSession(other)).toBe(second.id);
 });
 it('withdraws questions the agent no longer needs: the card closes, the final answer no longer lists them, a late answer is refused',async()=>{
  // Production: two questions asked without waiting stayed open for hours after the work went on another way, and every answer ended
  // with "⏳ 답을 기다리는 질문 2개 …". The agent can now take them back with ask_wait withdraw.
  let first='',second='';
  const model=scriptedModel((request,call):Turn=>{
   const results=toolResults(request);
   if(call===0)return {tools:[{name:'ask_user',args:{question:'빌드를 확인할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}],wait:false}},{name:'ask_user',args:{question:'업데이트하셨나요?',kind:'text',wait:false}}]};
   if(call===1){first=askId(results[0]!.text)!;second=askId(results[1]!.text)!;return {tools:[{name:'ask_wait',args:{ids:[first,second],withdraw:true}}]};}
   return {text:'정리: '+results.at(-1)!.text};
  });
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'정리해줘')).runId);
  expect(result.finalText).toContain('Withdrew '+first);
  expect(result.finalText).toContain(second);
  expect(result.finalText).not.toContain('답을 기다리는 질문');
  expect(service.questions.open(session.id)).toHaveLength(0);
  const closed=(await service.detail(session.id)).events.filter(event=>event.type==='run.question'&&event.payload.state==='closed').map(event=>event.payload);
  expect(closed.map(item=>item.askId).sort()).toEqual([first,second].sort());
  expect(String(closed[0]!.note)).toContain('거둬들였습니다');
  // A late click on a withdrawn card is refused, never taken as a new request.
  await expect(send(service,session.id,'질문: 빌드를 확인할까요?\n답변: 예')).rejects.toMatchObject({code:'question_closed'});
 });
 it('waits for the answer in ask_wait, which then takes it instead of a separate note',async()=>{
  let id='';
  const model=scriptedModel((request,call):Turn=>{
   const results=toolResults(request);
   if(call===0)return {tools:[{name:'ask_user',args:{question:'계속할까요?',kind:'single',options:[{label:'예'},{label:'아니오'}],wait:false}}]};
   if(call===1){id=askId(results[0]!.text)!;return {tools:[{name:'ask_wait',args:{id,timeoutMs:20000}}]};}
   return {text:'대기 결과: '+results.at(-1)!.text};
  });
  const service=await make(model),session=await service.createSession({});
  const live:NativeEvent[]=[];service.subscribe(session.id,event=>live.push(event));
  const accepted=await send(service,session.id,'확인해줘');
  await until(()=>live.some(event=>event.type==='tool.start'&&event.payload.name==='ask_wait'),'ask_wait to start');
  await new Promise(resolve=>setTimeout(resolve,50));
  expect((await send(service,session.id,'질문: 계속할까요?\n답변: 예')).steered).toBe(true);
  const result=await finish(service,accepted.runId);
  expect(result.finalText).toContain('Question '+id+' ("계속할까요?") was answered');
  expect(result.finalText).toContain('답변: 예');
  // Taken by ask_wait: the agent did not also get it as "[AgentOS] 질문 … 답이 왔습니다".
  expect(model.requests.flatMap(request=>userTexts(request)).some(text=>text.includes('에 답이 왔습니다'))).toBe(false);
  // Without an answer it returns when the time is up.
  const quiet=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'ask_user',args:{question:'아무도 답하지 않는 질문',kind:'text',wait:false}}]}:call===1?{tools:[{name:'ask_wait',args:{timeoutMs:1000}}]}:{text:toolResults(request).at(-1)!.text});
  const other=await make(quiet),otherSession=await other.createSession({});
  const timedOut=await finish(other,(await send(other,otherSession.id,'물어봐')).runId);
  expect(timedOut.finalText).toContain('No answer yet to q-');
 });

 it('no longer ends the run on wait:true: the call waits for the answer and returns it, as the default does',async()=>{
  const question={question:'어느 쪽?',kind:'single',options:[{label:'A'},{label:'B'}],wait:true};
  const model=scriptedModel(request=>toolResults(request).length?{text:'고른 것: '+toolResults(request).at(-1)!.text}:{text:'골라 주세요.',tools:[{name:'ask_user',args:question}]});
  const service=await make(model),session=await service.createSession({});
  const accepted=await send(service,session.id,'시작');
  await until(()=>service.questions.open(session.id).length===1,'the question');
  expect(model.requests).toHaveLength(1);
  expect((await send(service,session.id,'질문: 어느 쪽?\n답변: B')).runId).toBe(accepted.runId);
  const answered=await finish(service,accepted.runId);
  expect(answered).toMatchObject({state:'succeeded',ask:null,question:null});
  expect(answered.finalText).toContain('고른 것: Question q-');
  expect(answered.finalText).toContain('답변: B');
  expect((await service.detail(session.id)).runs).toHaveLength(1);
 });
});
