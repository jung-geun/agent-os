import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {failureHint} from '../../apps/control/src/native-model-escalation.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts} from './native-model.ts';

/** A message written in a sub-agent's own chat post (discord-forum.ts): into the child while it works, else it continues the child. */
describe('messages for a sub-agent from its post',()=>{
 let f:IntegrationFixture;
 const agents:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{for(const agent of agents.splice(0))await agent.close().catch(()=>undefined);await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
 const gate=()=>{let open!:()=>void;const hold=new Promise<void>(resolve=>{open=resolve;});return {hold,open};};
 const subSession=async(mainSessionId:string)=>{const [row]=await f.db.sql`SELECT id FROM native_sessions WHERE parent_session_id=${mainSessionId}`;return row?String(row.id):null;};
 const origin={kind:'guild' as const,channelId:'6161616161',guildId:'31313131',userId:'123456789'};

 it('puts the message into the working child and tells its parent; the same message twice goes in once',async()=>{
  const held=gate();
  let childCalls=0;
  const model=scriptedModel(request=>{
   if(!isMain(request)){
    childCalls++;
    if(childCalls===1)return {tools:[{name:'list_dir',args:{path:'.'}}],hold:held.hold};
    return {text:'하위: '+(userTexts(request).find(text=>text.includes('직접 지시했습니다'))?'지시 받음':'지시 없음')};
   }
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'로그 정리'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'끝: '+(userTexts(request).some(text=>text.includes('하위 게시물에서 사용자가 지시'))?'알림 받음':'알림 없음')};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'부모'});
  const main=await agent.submit(session.id,{message:'정리 맡겨',idempotencyKey:'m1'});
  await until(async()=>childCalls===1&&!!await subSession(session.id),'child working');
  const sub=(await subSession(session.id))!;
  const first=await agent.childMessage({sessionId:sub,message:'에러 로그만 남겨',idempotencyKey:'discord:1',sender:'alex',origin});
  expect(first).toMatchObject({mode:'steered',attached:true,parentRunId:main.runId});
  expect(await agent.childMessage({sessionId:sub,message:'에러 로그만 남겨',idempotencyKey:'discord:1',origin})).toMatchObject({mode:'steered',runId:first.runId});
  held.open();
  expect(await agent.completion(main.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'끝: 알림 받음'});
  const [child]=await f.db.sql`SELECT final_text FROM native_runs WHERE session_id=${sub}`;
  expect(child?.final_text).toBe('하위: 지시 받음');
  const steered=await f.db.sql`SELECT payload FROM native_events WHERE session_id=${sub} AND type='run.steered'`;
  expect(steered).toHaveLength(1);
 },60000);

 it('continues a child that finished, with the message as its new instruction; refuses a main session',async()=>{
  const model=scriptedModel(request=>{
   if(!isMain(request)){
    const last=userTexts(request).at(-1)??'';
    return {text:last.includes('사용자 지시: 테스트도 추가해')?'테스트 추가함':'처음 결과'};
   }
   const results=toolResults(request),spawned=results.find(item=>item.name==='spawn_agent');
   if(!spawned)return {tools:[{name:'spawn_agent',args:{role:'task',task:'기능 구현'}}]};
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]!}}]};
   return {text:'완료'};
  });
  const agent=await make(model);
  const session=await agent.createSession({title:'부모'});
  const main=await agent.submit(session.id,{message:'구현 맡겨',idempotencyKey:'m1'});
  expect(await agent.completion(main.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded'});
  const sub=(await subSession(session.id))!;
  const resumed=await agent.childMessage({sessionId:sub,message:'테스트도 추가해',idempotencyKey:'discord:2',sender:'alex',origin});
  expect(resumed).toMatchObject({mode:'resumed',attached:false,parentRunId:main.runId});
  expect(await agent.completion(resumed.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'테스트 추가함'});
  // The continuation started from the child's own transcript: its task, then the new instruction.
  const request=model.requests.filter(item=>!isMain(item)).at(-1)!;
  // A progressive child's task ends with the one-line "FAILED:" hint (agent.modelEscalation, 2026-12-19).
  expect(userTexts(request)[0]).toBe('기능 구현'+failureHint);
  expect(userTexts(request).at(-1)).toContain('사용자 지시: 테스트도 추가해');
  // The same message again finds the same run.
  expect(await agent.childMessage({sessionId:sub,message:'테스트도 추가해',idempotencyKey:'discord:2',origin})).toMatchObject({runId:resumed.runId});
  await expect(agent.childMessage({sessionId:session.id,message:'x',idempotencyKey:'discord:3'})).rejects.toMatchObject({status:404});
 },60000);
});
