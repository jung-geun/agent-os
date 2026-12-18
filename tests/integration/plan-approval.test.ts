import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {modelRolesFile,presetsFile} from '../../apps/control/src/native-model-roles.ts';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolNamesOf,toolResults,type Turn} from './native-model.ts';

/*
 * Plan approval (Claude Code's ExitPlanMode): in plan mode the agent explores with read tools, then submits its plan with
 * exit_plan_mode. The plan is a question card; approving switches the conversation's mode and the same run goes on with the plan,
 * feedback sends it back to planning, a refusal stops it. Outside plan mode the tool is not offered and refuses a call.
 */
describe('plan approval (exit_plan_mode)',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{safety.reset();f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();safety.reset();},60000);
 async function make(model:ReturnType<typeof scriptedModel>){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let i=0;i<400;i++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const plan='1. README를 읽는다\n2. 테스트를 고친다';
 /** A model that submits the plan on its first turn and reports the tool result (and the tools it was offered) afterwards. */
 const planner=()=>scriptedModel((request):Turn=>{
  const results=toolResults(request);
  if(!results.length)return {tools:[{name:'exit_plan_mode',args:{plan}}]};
  return {text:'결과: '+results.at(-1)!.text+'\n도구: '+toolNamesOf(request).join(',')};
 });
 async function planned(answer:string){
  const model=planner(),service=await make(model),session=await service.createSession({});
  await service.setSessionPermissionMode(session.id,{mode:'plan'});
  const accepted=await send(service,session.id,'테스트를 고칠 계획을 세워줘');
  await until(()=>service.questions.open(session.id).length===1,'the plan card');
  const [card]=service.questions.open(session.id);
  expect(card!.question.question).toContain('계획');
  expect(card!.question.options!.map(option=>option.label)).toEqual(expect.arrayContaining(['승인하고 자동 모드로 실행','승인하고 편집 수락 모드로','승인(수동 모드)','거절']));
  expect(card!.question.call).toMatchObject({input:plan});
  const steered=await send(service,session.id,'질문: '+card!.question.question+'\n답변: '+answer);
  expect(steered).toMatchObject({runId:accepted.runId,steered:true});
  const result=await finish(service,accepted.runId);
  return {service,session,model,result};
 }

 it('is offered in plan mode only; outside it the tool is not offered and a call is refused',async()=>{
  const model=scriptedModel((request):Turn=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'exit_plan_mode',args:{plan}}]};
   return {text:'결과: '+results.at(-1)!.text};
  });
  const service=await make(model),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'바로 해줘')).runId);
  expect(toolNamesOf(model.requests[0]!)).not.toContain('exit_plan_mode');
  expect(result.finalText).toMatch(/not found|not (offered|available)|plan mode only/i);
  expect((await service.permissionMode(session.id)).mode).toBe('auto');
 });

 it('approving switches the mode and the same run goes on with the plan',async()=>{
  const {service,session,model,result}=await planned('승인하고 자동 모드로 실행');
  expect(result.state).toBe('succeeded');
  expect(toolNamesOf(model.requests[0]!)).toContain('exit_plan_mode');
  expect(result.finalText).toContain('auto');
  expect(result.finalText).toContain('계획에 따라');
  expect((await service.permissionMode(session.id)).mode).toBe('auto');
  expect(model.requests).toHaveLength(2);
 });

 it('approving with accept-edits or manual sets that mode',async()=>{
  const edits=await planned('승인하고 편집 수락 모드로');
  expect((await edits.service.permissionMode(edits.session.id)).mode).toBe('acceptEdits');
  const manual=await planned('승인(수동 모드)');
  expect((await manual.service.permissionMode(manual.session.id)).mode).toBe('manual');
 });

 it('a refusal keeps plan mode and tells the agent; typed feedback sends it back to planning',async()=>{
  const refused=await planned('거절');
  expect(refused.result.finalText).toContain('거절');
  expect((await refused.service.permissionMode(refused.session.id)).mode).toBe('plan');
  const feedback=await planned('2번 전에 실패하는 테스트부터 확인해');
  expect(feedback.result.finalText).toContain('2번 전에 실패하는 테스트부터 확인해');
  expect(feedback.result.finalText).toContain('다시');
  expect((await feedback.service.permissionMode(feedback.session.id)).mode).toBe('plan');
 });

 const MEMBER={kind:'discord' as const,userId:'222333444',manager:false};
 const reply=async(service:NativeAgentService,sessionId:string,message:string,requester?:typeof MEMBER)=>(await finish(service,(await service.submit(sessionId,{message,idempotencyKey:randomUUID()},requester)).runId)).finalText??'';

 it('/preset applies model, effort and mode through /model, /effort and /mode, with the same rules for a chat member',async()=>{
  await f.store.set(presetsFile,JSON.stringify({계획:{permissionMode:'plan',effort:'high'},빠르게:{permissionMode:'auto'}}));
  const service=await make(scriptedModel(():Turn=>({text:'ok'}))),session=await service.createSession({});
  expect(await reply(service,session.id,'/preset')).toMatch(/`계획`[\s\S]*`빠르게`/);
  expect(await reply(service,session.id,'/preset 없는것')).toContain('찾을 수 없습니다');
  // A chat member cannot change the mode (or the effort, a setting for every conversation) through a preset either.
  const refused=await reply(service,session.id,'/preset 계획',MEMBER);
  expect(refused).toContain('관리자만');
  expect((await service.permissionMode(session.id)).mode).toBe('auto');
  // The owner can: the conversation goes to plan mode, and the web route answers with the same text.
  expect(await reply(service,session.id,'/preset 계획')).toContain('계획');
  expect((await service.permissionMode(session.id)).mode).toBe('plan');
  const web=await service.applyPreset(session.id,'빠르게');
  expect(web.text).toContain('빠르게');
  expect((await service.permissionMode(session.id)).mode).toBe('auto');
  await expect(service.applyPreset(session.id,'없는것')).rejects.toMatchObject({code:'not_found'});
 },60000);

 it('model roles: entering plan mode takes the plan model, leaving it the default one; other switches keep the model',async()=>{
  await f.store.set(modelRolesFile,JSON.stringify({plan:nativeSpec.id,default:nativeSpec.id}));
  const service=await make(scriptedModel(():Turn=>({text:'ok'}))),session=await service.createSession({});
  await f.db.sql`UPDATE native_sessions SET model=${'kept-model'} WHERE id=${session.id}`;
  await service.setSessionPermissionMode(session.id,{mode:'manual'});
  expect((await service.getSession(session.id)).model).toBe('kept-model');
  await service.setSessionPermissionMode(session.id,{mode:'plan'});
  expect((await service.getSession(session.id)).model).toBe(nativeSpec.id);
  await f.db.sql`UPDATE native_sessions SET model=${'kept-model'} WHERE id=${session.id}`;
  await service.setSessionPermissionMode(session.id,{mode:'plan'});
  expect((await service.getSession(session.id)).model).toBe('kept-model');
  await service.setSessionPermissionMode(session.id,{mode:'auto'});
  expect((await service.getSession(session.id)).model).toBe(nativeSpec.id);
 },60000);
});
