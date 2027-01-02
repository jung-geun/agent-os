import {listDevPipeline} from '../../apps/control/src/dev-pipeline.ts';
import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError} from '@agent-os/contracts';
import {alwaysChoiceLabel} from '@agent-os/contracts/tool-permissions';
import type {NativeQuestionQueue,NativeQueueResult} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {registerNativeAgentRoutes} from '../../apps/control/src/native-agent-routes.ts';
import {waitingLine,type AsyncAsk} from '../../apps/control/src/native-async.ts';
import {confirmQuestion} from '../../apps/control/src/native-safety.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,type Turn} from './native-model.ts';

// The question queue (질문함): every open question in one list; answered, refused or closed in one go through the same paths as a single one.
describe('question queue API',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService,app:FastifyInstance,base:string,delegated=false;
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});delegated=false;
  const model=scriptedModel((request):Turn=>{
   if(!toolResults(request).length)return {tools:[{name:'ask_user',args:{question:'배포 대상은?',kind:'single',options:[{label:'스테이징'},{label:'운영'}],wait:false}},{name:'ask_user',args:{question:'로그 보관 기간은?',kind:'text',wait:false}}]};
   return {text:'정리: '+(toolResults(request).at(-1)?.text??'').slice(0,40)};
  });
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const owner=async()=>({...f.owner,delegated});
  registerNativeAgentRoutes(app,{agent:service,auth:{ownerPrincipal:owner as never,requireOwnerMutation:owner as never}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{await service?.close();await app?.close();await f?.close();},60000);

 const call=async<T>(method:'GET'|'POST',path:string,body?:unknown):Promise<{status:number;body:T}>=>{
  const response=await fetch(base+path,{method,headers:body?{'content-type':'application/json'}:{},...body?{body:JSON.stringify(body)}:{}});
  return {status:response.status,body:await response.json() as T};
 };
 const list=async(scope:string)=>(await call<NativeQuestionQueue>('GET','/api/native-agent/questions?scope='+encodeURIComponent(scope))).body;
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 /** A conversation with its two questions open (the scripted run asked and ended). */
 async function asked(title:string){
  const session=await service.createSession({title});
  const accepted=await service.submit(session.id,{message:'물어봐',idempotencyKey:randomUUID()});
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  return session;
 }
 /** A confirmation card the way a waiting call holds it: a waiter stands in for the call. */
 function card(sessionId:string,text:string){
  const question=confirmQuestion(text,'call-'+randomUUID(),{rules:'규칙 요약',scopes:['session']},{tool:'exec',input:'npm test'});
  const added=service.questions.add({runId:randomUUID(),sessionId,toolCallId:'c-'+randomUUID(),question,requester:null,source:'대화 「카드 대화」 · 하위 에이전트 「린트 작업」 abcd1234'})!;
  let answered='';added.ask.waiters.add(ask=>{answered=ask.answer??'';});
  return {ask:added.ask,answered:()=>answered};
 }

 it('lists open questions by scope with source, kind, time and the question itself',async()=>{
  const one=await asked('첫 대화'),two=await asked('둘째 대화');
  const cardAsk=card(one.id,'exec: npm test').ask;
  const all=await list('all');
  expect(all.scope).toBe('all');
  expect(all.questions).toHaveLength(5);
  const mine=await list('session:'+one.id);
  expect(mine.questions.map(item=>item.sessionId)).toEqual([one.id,one.id,one.id]);
  expect(mine.questions.map(item=>item.kind).sort()).toEqual(['card','question','question']);
  const found=mine.questions.find(item=>item.askId===cardAsk.id)!;
  expect(found).toMatchObject({sessionTitle:expect.stringMatching(/\S/),subAgent:'린트 작업',runId:cardAsk.runId.slice(0,8),batchable:true,question:{call:{tool:'exec',input:'npm test'}}});
  expect(Date.parse(found.askedAt)).toBeGreaterThan(0);
  expect((await list('session:'+two.id)).questions).toHaveLength(2);
  expect((await call('GET','/api/native-agent/questions?scope=nope')).status).toBe(422);
  expect(JSON.stringify(all)).not.toContain('agent_');
 });

 it('answers many at once into their conversations; the second request is refused with 409 as a late answer',async()=>{
  const one=await asked('첫 대화'),two=await asked('둘째 대화');
  const [a,b]=(await list('session:'+one.id)).questions,[c]=(await list('session:'+two.id)).questions;
  const first=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:a!.askId,answer:a!.question.kind==='single'?'스테이징':'30일'},{askId:c!.askId,answer:c!.question.kind==='single'?'운영':'7일'},{askId:'q-nope00',answer:'x'}]});
  expect(first.status).toBe(200);
  expect(first.body.results.map(item=>[item.ok,item.status])).toEqual([[true,200],[true,200],[false,404]]);
  await until(()=>service.questions.open(one.id).length===1&&service.questions.open(two.id).length===1,'answers taken');
  expect((await list('all')).questions.map(item=>item.askId)).not.toContain(a!.askId);
  // Answering again: already answered, 409.
  const again=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:a!.askId,answer:'운영'}]});
  expect(again.status).toBe(409);
  expect(again.body.results[0]).toMatchObject({ok:false,status:409,code:'question_answered'});
  const timeline=await listDevPipeline(f.db,{}),decisions=timeline.lanes.find(lane=>lane.sessionId===one.id)?.events.filter(event=>event.kind==='decision');
  expect(decisions).toMatchObject([{actor:{kind:'human',role:'owner',channel:'web'},question:a!.question.question,
   answer:a!.question.kind==='single'?'스테이징':'30일'}]);
  expect(b).toBeTruthy();
 });

 it('accepts the still-open item when another item in the batch was answered elsewhere',async()=>{
  const one=await asked('대화 하나'),two=await asked('대화 둘');
  const a=(await list('session:'+one.id)).questions[0]!,b=(await list('session:'+two.id)).questions[0]!;
  const entry=(ask:typeof a)=>({askId:ask.askId,answer:ask.question.kind==='single'?'스테이징':'30일'});
  await service.submit(one.id,{message:'질문: '+a.question.question+'\n답변: '+entry(a).answer,idempotencyKey:randomUUID()});
  const batch=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[entry(a),entry(b)]});
  expect(batch.status).toBe(200);
  expect(batch.body.results.map(item=>[item.askId,item.status])).toEqual([[a.askId,409],[b.askId,200]]);
  expect((await list('all')).questions.map(item=>item.askId)).not.toContain(b.askId);
 });

 it('closes many at once like a withdraw: closed, the note recorded, a late answer is 409 question_closed',async()=>{
  const one=await asked('첫 대화');
  const ids=(await list('session:'+one.id)).questions.map(item=>item.askId);
  const closed=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/dismiss',{items:ids.map(askId=>({askId}))});
  expect(closed.status).toBe(200);
  expect(closed.body.results.every(item=>item.ok)).toBe(true);
  expect((await list('all')).questions).toHaveLength(0);
  const ask=service.questions.find(ids[0]!)!;
  expect(ask).toMatchObject({state:'closed',closedNote:'⏹ 소유자가 질문함에서 닫았습니다'});
  const events=(await service.detail(one.id)).events.filter(event=>event.type==='run.question'&&event.payload.state==='closed');
  expect(events).toHaveLength(2);
  expect(events[0]!.payload.note).toBe('⏹ 소유자가 질문함에서 닫았습니다');
  const late=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:ids[0]!,answer:'30일'}]});
  expect(late.status).toBe(409);
  expect(late.body.results[0]).toMatchObject({code:'question_closed'});
  // The message route refuses the same late answer too.
  await expect(service.submit(one.id,{message:'질문: '+ask.question.question+'\n답변: 30일',idempotencyKey:randomUUID()})).rejects.toMatchObject({status:409});
  expect((await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/dismiss',{items:[{askId:ids[0]!}]})).status).toBe(409);
 });

 it('answers a confirmation card once or refuses it in a batch; "항상 허용" is refused there and the card keeps waiting',async()=>{
  const session=await service.createSession({title:'카드 대화'});
  const allow=card(session.id,'exec: npm test'),deny=card(session.id,'exec: rm -rf build'),forever=card(session.id,'exec: git push');
  const result=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:allow.ask.id,answer:'한 번 허용'},{askId:deny.ask.id,answer:'거절'},{askId:forever.ask.id,answer:alwaysChoiceLabel('session')}]});
  expect(result.body.results.map(item=>[item.ok,item.status,item.code??''])).toEqual([[true,200,''],[true,200,''],[false,422,'invalid_input']]);
  expect(allow.ask.state).toBe('answered');expect(allow.answered()).toContain('한 번 허용');
  expect(deny.ask.state).toBe('answered');expect(deny.answered()).toContain('거절');
  expect(forever.ask.state).toBe('waiting');
  // Free text is no batch answer for a card either.
  const free=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:forever.ask.id,answer:'그냥 해'}]});
  expect(free.body.results[0]).toMatchObject({ok:false,status:422});
  expect(forever.ask.state).toBe('waiting');
  // A card nobody waits for any more closes and tells so (409).
  const orphan=service.questions.add({runId:randomUUID(),sessionId:session.id,toolCallId:'c-x',question:confirmQuestion('exec: ls','call-orphan'),requester:null})!.ask;
  const gone=await call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{items:[{askId:orphan.id,answer:'한 번 허용'}]});
  expect(gone.status).toBe(409);
  expect(orphan.state).toBe('closed');
 });

 it('allows a scope offered by exactly one card, not a scope it did not offer',async()=>{
  const session=await service.createSession({title:'권한 선택'}),one=card(session.id,'exec: test one'),two=card(session.id,'exec: test two');
  const callCard=(askId:string,answer:string)=>call<{results:NativeQueueResult[]}>('POST','/api/native-agent/questions/answer',{singleCard:true,items:[{askId,answer}]});
  expect((await callCard(one.ask.id,alwaysChoiceLabel('global'))).body.results[0]).toMatchObject({ok:false,status:422});
  const batch=await call('POST','/api/native-agent/questions/answer',{singleCard:true,items:[{askId:one.ask.id,answer:alwaysChoiceLabel('session')},{askId:two.ask.id,answer:alwaysChoiceLabel('session')}]});
  expect(batch.status).toBe(422);expect(one.ask.state).toBe('waiting');expect(two.ask.state).toBe('waiting');
  expect((await callCard(one.ask.id,alwaysChoiceLabel('session'))).body.results[0]).toMatchObject({ok:true,status:200});
  expect(one.answered()).toContain(alwaysChoiceLabel('session'));
  // The dashboard's card sends its complete message: it is not wrapped a second time.
  const full='질문: '+two.ask.question.question+'\n답변: 한 번 허용';
  expect((await callCard(two.ask.id,full)).body.results[0]).toMatchObject({ok:true,status:200});
  expect(two.answered()).toBe(full);
 });

 it('is the owner’s alone: a delegated credential is refused, and the agent policy denies the routes',async()=>{
  delegated=true;
  expect((await call('GET','/api/native-agent/questions?scope=all')).status).toBe(403);
  expect((await call('POST','/api/native-agent/questions/answer',{items:[{askId:'q-abc123',answer:'x'}]})).status).toBe(403);
  expect((await call('POST','/api/native-agent/questions/dismiss',{items:[{askId:'q-abc123'}]})).status).toBe(403);
  const rules=agentRoutePolicies.filter(rule=>rule[1].startsWith('/api/native-agent/questions'));
  expect(rules.map(rule=>rule[2])).toEqual(['deny','deny','deny']);
 });

 it('denies delegated viewers every dashboard endpoint before opening a stream',async()=>{
  delegated=true;
  for(const path of ['/dashboard','/dashboard/usage','/dashboard/plans','/dashboard/inbox-events']){
   expect((await call('GET','/api/native-agent'+path)).status).toBe(403);
   expect(agentRoutePolicies.find(([method,url])=>method==='GET'&&url==='/api/native-agent'+path)?.[2]).toBe('deny');
  }
 });

 it('ends a final answer with the open questions, one short line each',()=>{
  const asks=[{question:{question:'아주 긴 질문 '.repeat(20),kind:'text'}},{question:{question:'둘째 질문',kind:'text'}}] as unknown as AsyncAsk[];
  const line=waitingLine(asks);
  const lines=line.split('\n');
  expect(lines).toHaveLength(3);
  expect(lines[0]).toBe('⏳ 답을 기다리는 질문 2개 — 웹 질문함이나 위 카드에서 답하세요 (시간 제한 없음)');
  expect(lines[1]!.length).toBeLessThan(140);expect(lines[2]).toBe('- 질문 · 둘째 질문');
  expect(line).not.toContain('"');
 });
});
