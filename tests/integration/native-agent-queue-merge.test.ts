import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {nativeQueueLimits} from '@agent-os/contracts/native-agent';
import {NativeAgentService,nativeLimits} from '../../apps/control/src/native-agent.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');

/*
 * A full conversation queue (NativeAgentService.enqueue / mergeQueued): below the bound messages queue as before; past it a message is
 * appended to the newest queued run (merged:true, its pictures too); refused (409) only when no queued run can take it. Repeated
 * request keys keep working. Real SQLite and Pi loop, scripted model; the agent's concurrency is filled so the runs wait.
 */
describe('conversation queue: merging into the newest queued run when full',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 let release:()=>void=()=>{};
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{release();for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const make=async()=>{
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(request=>/^s\d+$/.test(userTexts(request).at(-1)!)?{hold:gate,text:'held'}:{text:'answered: '+userTexts(request).at(-1)});
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  // Other conversations take every slot, so this conversation's messages wait as queued runs.
  for(let index=0;index<nativeLimits.maxConcurrentMainRuns;index++)await service.submit((await service.createSession({})).id,{message:'s'+index,idempotencyKey:randomUUID()});
  return service;
 };
 const send=(service:NativeAgentService,sessionId:string,message:string,key:string=randomUUID(),requester?:Parameters<NativeAgentService['submit']>[2])=>service.submit(sessionId,{message,idempotencyKey:key},requester);
 const runOf=async(service:NativeAgentService,sessionId:string,runId:string)=>(await service.detail(sessionId)).runs.find(run=>run.id===runId)!;

 it('queues under host pressure and retries without another message or changing owner limits',async()=>{
  let pressured=true,probes=0;const model=scriptedModel(()=>({text:'done'}));
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},memoryPressure:async()=>{probes++;return pressured;},models:model.api,store:f.store,audit:async()=>{}});
  services.push(service);await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
  const limits=service.limits(),session=await service.createSession({}),run=await send(service,session.id,'work');
  await expect.poll(()=>probes).toBe(1);expect((await runOf(service,session.id,run.runId)).state).toBe('queued');expect(model.requests).toHaveLength(0);
  pressured=false;expect((await service.completion(run.runId,AbortSignal.timeout(15000))).state).toBe('succeeded');expect(service.limits()).toEqual(limits);
 },30000);

 it('defaults to 20 and is the manager setting agent.maxQueuedPerSession (1~50), kept across a restart',async()=>{
  const service=await make();
  expect(nativeLimits.maxQueuedPerSession).toBe(20);
  expect(service.queueLimit()).toBe(20);
  expect((await service.status()).limits.maxQueuedPerSession).toBe(20);
  const settings=installAgentOSSettings(service,{agent:service,store:f.store,audit:async()=>{}});
  const row=(await settings.entries()).items.find(item=>item.key==='agent.maxQueuedPerSession');
  expect(row).toMatchObject({value:20,who:'manager',values:nativeQueueLimits.min+' ~ '+nativeQueueLimits.max+' (기본 20)'});
  await expect(settings.ownerSet({key:'agent.maxQueuedPerSession',value:51,reason:'t'})).rejects.toMatchObject({code:'invalid_input'});
  await expect(settings.ownerSet({key:'agent.maxQueuedPerSession',value:0,reason:'t'})).rejects.toMatchObject({code:'invalid_input'});
  expect(await settings.ownerSet({key:'agent.maxQueuedPerSession',value:'7',reason:'t'})).toMatchObject({old:20,new:7,changed:true});
  expect((await service.status()).limits.maxQueuedPerSession).toBe(7);
  release();await service.close();services.splice(0);
  const again=await make();
  expect(again.queueLimit()).toBe(7);
 },60000);

 it('(a) queues below the bound as before; (b) past it merges into the newest queued run with its picture; (d) repeated keys stay the same request',async()=>{
  const service=await make();
  await service.setQueueLimit(2);
  const session=await service.createSession({title:'queue'});
  // (a) The running slot plus two waiting: three queued runs of their own, in order.
  const queued=[await send(service,session.id,'q0'),await send(service,session.id,'q1'),await send(service,session.id,'q2','key-q2')];
  expect(queued.map(item=>[item.state,item.position,'merged' in item])).toEqual([['queued',0,false],['queued',1,false],['queued',2,false]]);
  // (b) Full: the next one joins the newest queued run, with its picture.
  const picture=await service.uploadAttachment({name:'shot.png',data:png.toString('base64')});
  const body={message:'추가 요청',idempotencyKey:'key-m1',attachmentIds:[picture.id]};
  const merged=await service.submit(session.id,body);
  expect(merged).toEqual({runId:queued[2]!.runId,state:'queued',position:2,merged:true});
  let run=await runOf(service,session.id,queued[2]!.runId);
  expect(run.prompt).toBe('q2\n\n---\n[대기열이 가득 차 이 요청에 이어 붙인 메시지]\n추가 요청');
  expect(run.attachments.map(item=>item.name)).toEqual(['shot.png']);
  expect((await service.detail(session.id)).runs.filter(item=>item.sessionId===session.id)).toHaveLength(3);
  const journal=(await service.detail(session.id)).events.filter(event=>event.type==='run.merged');
  expect(journal).toHaveLength(1);
  expect(journal[0]).toMatchObject({runId:queued[2]!.runId,payload:{text:'추가 요청',key:'key-m1'}});
  // (d) The same request again: the same merge, nothing appended twice; another text under its key is refused.
  expect(await service.submit(session.id,body)).toEqual({runId:queued[2]!.runId,state:'queued',position:0,merged:true});
  run=await runOf(service,session.id,queued[2]!.runId);
  expect(run.prompt.split('추가 요청')).toHaveLength(2);
  expect(run.attachments).toHaveLength(1);
  await expect(send(service,session.id,'다른 내용','key-m1')).rejects.toMatchObject({code:'idempotency_conflict'});
  // The message that started the run, sent again under its own key, is still that run (its hash changed with the merge).
  expect(await send(service,session.id,'q2','key-q2')).toMatchObject({runId:queued[2]!.runId});
  await expect(send(service,session.id,'q2 바뀜','key-q2')).rejects.toMatchObject({code:'idempotency_conflict'});
  // A second merge goes into the same newest run.
  expect(await send(service,session.id,'또 하나')).toMatchObject({runId:queued[2]!.runId,merged:true});
  release();
  for(const item of queued.slice(0,2))expect((await service.completion(item.runId,AbortSignal.timeout(20_000))).finalText).toMatch(/^answered: q\d$/);
  const last=await service.completion(queued[2]!.runId,AbortSignal.timeout(20_000));
  expect(last.state).toBe('succeeded');
  expect(last.finalText).toContain('q2');
  expect(last.finalText).toContain('추가 요청');
  expect(last.finalText).toContain('또 하나');
  // Repeated after the run finished: still that merge, not a new run or a message steered elsewhere.
  expect(await service.submit(session.id,body)).toMatchObject({runId:queued[2]!.runId,merged:true});
 },60000);

 it('(c) refuses with 409 when no queued run can take it: every open run is running, the prompt would be too long, or a lower role',async()=>{
  const service=await make();
  await service.setQueueLimit(1);
  // Every open run of the conversation is running (two working elsewhere, as after a generation switch): nothing to merge into.
  const busy=await service.createSession({title:'busy'});
  for(const index of [0,1])await f.db.sql`INSERT INTO native_runs(owner_generation,id,session_id,role,idempotency_key,prompt,prompt_hash,state,model) VALUES(${null},${randomUUID()},${busy.id},'main',${'busy-'+index},'x',${'0'.repeat(64)},'running',${null})`;
  await expect(send(service,busy.id,'하나 더')).rejects.toMatchObject({code:'capacity_exceeded',status:409,message:expect.stringContaining('이 대화의 대기열(1개)이 가득 찼고')});
  await f.db.sql`UPDATE native_runs SET state='cancelled' WHERE session_id=${busy.id}`;
  const session=await service.createSession({title:'full'});
  const first=await send(service,session.id,'x0',undefined,{kind:'discord',userId:'m',manager:false}),second=await send(service,session.id,'x1',undefined,{kind:'discord',userId:'m',manager:false});
  expect([first.merged,second.merged]).toEqual([undefined,undefined]);
  // Too long for one prompt together.
  await expect(send(service,session.id,'z'.repeat(nativeQueueLimits.maxPromptChars),undefined,{kind:'discord',userId:'m',manager:false})).rejects.toMatchObject({code:'capacity_exceeded'});
  // A guest's message never joins a member's run (the steering rule); a manager's may.
  await expect(send(service,session.id,'guest',undefined,{kind:'discord',userId:'g',manager:false,guest:true})).rejects.toMatchObject({code:'capacity_exceeded'});
  expect(await send(service,session.id,'관리자 추가')).toMatchObject({runId:second.runId,merged:true});
  expect((await runOf(service,session.id,second.runId)).prompt).toContain('관리자 추가');
 },60000);
});
