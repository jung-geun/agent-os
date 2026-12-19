import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {isSideCommand,parseNativeCommand,parseQueuePrefix,type NativeQueue} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {installAgentOSSettings} from '../../apps/control/src/agentos-settings-tool.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

/*
 * Message queue mode (native-queue-mode.ts): "지금 끼어들기" (steer, the default) puts a message into the working run; "끝난 뒤 보내기"
 * (followUp: the body's queueMode, agent.queueMode, or the prefixes >>, /later, /now) waits as a run of its own and starts after it, in
 * order. Waiting messages can be listed, edited, reordered, cancelled and cleared until they start; steered ones are shown as delivered.
 * Real SQLite and Pi loop with a scripted model whose first request holds until released.
 */
describe('message queue: steer or follow-up, and the waiting messages',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 let release:()=>void=()=>{};
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{release();for(const service of services.splice(0))await service.close().catch(()=>undefined);await f?.close();},60000);
 const make=async(hold=true)=>{
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(request=>hold&&userTexts(request).at(-1)==='work'?{hold:gate,text:'held'}:{text:'answered: '+userTexts(request).at(-1)});
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {service,model};
 };
 const send=(service:NativeAgentService,sessionId:string,message:string,extra:Record<string,unknown>={})=>service.submit(sessionId,{message,idempotencyKey:randomUUID(),...extra});
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const busy=async(service:NativeAgentService,model:ReturnType<typeof scriptedModel>)=>{
  const session=await service.createSession({title:'queue'});
  const work=await send(service,session.id,'work');
  await until(()=>model.requests.some(request=>userTexts(request).at(-1)==='work'),'the working run asking the model');
  return {session,work};
 };

 it('prefixes: >> and /later follow up, /now steers, a block quote is not one; /queue lists on the side',()=>{
  expect(parseQueuePrefix('>> 나중에 해')).toEqual({mode:'followUp',text:'나중에 해'});
  expect(parseQueuePrefix('  >>나중에')).toEqual({mode:'followUp',text:'나중에'});
  expect(parseQueuePrefix('/later 끝나면 요약')).toEqual({mode:'followUp',text:'끝나면 요약'});
  expect(parseQueuePrefix('/later@agentos_bot 텔레그램')).toEqual({mode:'followUp',text:'텔레그램'});
  expect(parseQueuePrefix('/now 바로')).toEqual({mode:'steer',text:'바로'});
  expect(parseQueuePrefix('>>> 인용문')).toEqual({mode:null,text:'>>> 인용문'});
  expect(parseQueuePrefix('a >> b')).toEqual({mode:null,text:'a >> b'});
  expect(parseQueuePrefix('/laterx')).toEqual({mode:null,text:'/laterx'});
  expect(isSideCommand(parseNativeCommand('/queue')!)).toBe(true);
  expect(isSideCommand(parseNativeCommand('/queue clear')!)).toBe(false);
 });

 it('steer stays the default; follow-ups wait for the run to end and start in order as new turns',async()=>{
  const {service,model}=await make();
  const {session,work}=await busy(service,model);
  const steered=await send(service,session.id,'steer me');
  expect(steered).toMatchObject({runId:work.runId,state:'running',steered:true});
  const first=await send(service,session.id,'>> later one');
  expect(first).toMatchObject({state:'queued',position:1,followUp:true});
  const second=await send(service,session.id,'later two',{queueMode:'followUp'});
  expect(second).toMatchObject({state:'queued',position:2,followUp:true});
  const queue=await service.queue(session.id);
  expect(queue).toMatchObject({defaultMode:'steer',running:true});
  expect(queue.items.map(item=>[item.kind,item.delivered,item.text,item.position])).toEqual([['steered',true,'steer me',null],['followUp',false,'later one',0],['followUp',false,'later two',1]]);
  release();
  expect((await service.completion(work.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect((await service.completion(first.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: later one');
  expect((await service.completion(second.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: later two');
  // The steered message was read inside the working run; each follow-up is a turn of its own after it, in the order sent.
  const lasts=model.requests.map(request=>userTexts(request).at(-1)).filter(text=>text&&!/제목|title/i.test(text));
  expect(lasts.indexOf('steer me')).toBeLessThan(lasts.indexOf('later one'));
  expect(lasts.indexOf('later one')).toBeLessThan(lasts.indexOf('later two'));
  const runs=(await service.detail(session.id)).runs;
  expect(runs.find(run=>run.id===first.runId)!.prompt).toBe('later one');
  expect((await service.queue(session.id)).items).toEqual([]);
 },60000);

 it('cancels, edits and reorders waiting messages; refuses delivered and started ones; clears the rest',async()=>{
  const {service,model}=await make();
  const {session,work}=await busy(service,model);
  await send(service,session.id,'steered in');
  const a=await send(service,session.id,'>> A'),b=await send(service,session.id,'>> B'),c=await send(service,session.id,'>> C');
  let queue=await service.queue(session.id);
  const delivered=queue.items.find(item=>item.delivered)!;
  await expect(service.cancelQueued(session.id,delivered.id)).rejects.toMatchObject({code:'already_delivered',status:409});
  await expect(service.editQueued(session.id,delivered.id,{message:'x'})).rejects.toMatchObject({code:'already_delivered'});
  await expect(service.cancelQueued(session.id,work.runId)).rejects.toMatchObject({code:'already_delivered'});
  queue=await service.editQueued(session.id,b.runId,{message:'B 고침'});
  expect(queue.items.filter(item=>!item.delivered).map(item=>item.text)).toEqual(['A','B 고침','C']);
  expect((await service.detail(session.id)).events.filter(event=>event.type==='run.queue_changed').map(event=>event.payload.action)).toEqual(['edited']);
  queue=await service.cancelQueued(session.id,a.runId);
  expect(queue.items.filter(item=>!item.delivered).map(item=>item.text)).toEqual(['B 고침','C']);
  expect((await service.detail(session.id)).runs.find(run=>run.id===a.runId)!.state).toBe('cancelled');
  await expect(service.reorderQueue(session.id,{order:[c.runId]})).rejects.toMatchObject({code:'queue_changed'});
  queue=await service.reorderQueue(session.id,{order:[c.runId,b.runId]});
  expect(queue.items.filter(item=>!item.delivered).map(item=>item.text)).toEqual(['C','B 고침']);
  // `/queue` answers on the side with the numbered list.
  expect((await service.sideCommand({message:'/queue',sessionId:session.id})).text).toMatch(/대기 중 2개[\s\S]*1\. \[끝난 뒤\] C[\s\S]*2\. \[끝난 뒤\] B 고침[\s\S]*전달 중 1개/);
  const cleared=await service.clearQueue(session.id);
  expect(cleared.cancelled).toBe(2);
  expect(cleared.queue.items.map(item=>item.kind)).toEqual(['steered']);
  release();
  expect((await service.completion(work.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  for(const run of [b,c])expect((await service.completion(run.runId,AbortSignal.timeout(20_000))).state).toBe('cancelled');
  await expect(service.editQueued(session.id,b.runId,{message:'late'})).rejects.toMatchObject({code:'already_delivered'});
 },60000);

 it('lists a steered message only while its run can still read it: not once a continuation took the run over, nor for a run nobody runs',async()=>{
  const {service,model}=await make();
  const {session,work}=await busy(service,model);
  await send(service,session.id,'steered in');
  const kinds=async()=>(await service.queue(session.id)).items.map(item=>[item.kind,item.text]);
  expect(await kinds()).toEqual([['steered','steered in']]);
  // A restart or a generation handover recorded a continuation of the run (upgrade-resume): its history holds the message already.
  const next=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state) VALUES(${next},${session.id},'main',${'upgrade-resume:'+work.runId},'continue',${'0'.repeat(64)},'cancelled')`;
  const taken=await service.queue(session.id);
  expect(taken.running).toBe(true);
  expect(taken.items).toEqual([]);
  await f.db.sql`DELETE FROM native_runs WHERE id=${next}`;
  expect(await kinds()).toEqual([['steered','steered in']]);
  // The run stopped, and its row is left 'running' (a process or generation that is gone wrote no end): nobody reads the message now.
  await service.cancel(work.runId);
  expect((await service.completion(work.runId,AbortSignal.timeout(20_000))).state).toBe('cancelled');
  await f.db.sql`UPDATE native_runs SET state='running',finished_at=NULL WHERE id=${work.runId}`;
  const orphan=await service.queue(session.id);
  expect(orphan.running).toBe(true);
  expect(orphan.items).toEqual([]);
  await f.db.sql`UPDATE native_runs SET state='cancelled' WHERE id=${work.runId}`;
 },60000);

 it('agent.queueMode switches the default (manager setting); /now still steers; a resent key stays the same request',async()=>{
  const {service,model}=await make();
  const settings=installAgentOSSettings(service,{agent:service,store:f.store,audit:async()=>{}});
  expect((await settings.entries()).items.find(item=>item.key==='agent.queueMode')).toMatchObject({value:'steer',who:'manager'});
  await expect(settings.ownerSet({key:'agent.queueMode',value:'sometimes',reason:'t'})).rejects.toMatchObject({code:'invalid_input'});
  expect(await settings.ownerSet({key:'agent.queueMode',value:'later',reason:'t'})).toMatchObject({old:'steer',new:'followUp',changed:true});
  // Nothing at work: a message simply starts, whatever the mode.
  const idle=await send(service,(await service.createSession({})).id,'한가할 때');
  expect(idle.followUp).toBeUndefined();
  expect((await service.completion(idle.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: 한가할 때');
  const {session,work}=await busy(service,model);
  const plain=await service.submit(session.id,{message:'기본은 이제 끝난 뒤',idempotencyKey:'k-plain'});
  expect(plain).toMatchObject({state:'queued',followUp:true});
  expect(await service.submit(session.id,{message:'기본은 이제 끝난 뒤',idempotencyKey:'k-plain'})).toMatchObject({runId:plain.runId});
  expect(await send(service,session.id,'/now 지금 반영')).toMatchObject({runId:work.runId,steered:true});
  expect(await send(service,session.id,'이번만 바로',{queueMode:'steer'})).toMatchObject({runId:work.runId,steered:true});
  expect((await service.queue(session.id)).defaultMode).toBe('followUp');
  release();
  expect((await service.completion(plain.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: 기본은 이제 끝난 뒤');
 },60000);

 it('chat channels: a >> or /later message waits as a follow-up, others steer by the default',async()=>{
  const {service,model}=await make();
  const first=await service.submitExternal({channel:'discord',externalRef:'chan-1',title:'t',message:'work',idempotencyKey:'d:1',origin:{platform:'telegram',userId:'u1'}} as Parameters<NativeAgentService['submitExternal']>[0]);
  await until(()=>model.requests.some(request=>userTexts(request).at(-1)==='work'),'the channel run working');
  const later=await service.submitExternal({channel:'discord',externalRef:'chan-1',title:'t',message:'>> 끝나면 정리',idempotencyKey:'d:2',origin:{platform:'telegram',userId:'u1'}} as Parameters<NativeAgentService['submitExternal']>[0]);
  expect(later).toMatchObject({state:'queued',followUp:true});
  const slash=await service.submitExternal({channel:'discord',externalRef:'chan-1',title:'t',message:'/later 그다음 보고',idempotencyKey:'d:3',origin:{platform:'telegram',userId:'u1'}} as Parameters<NativeAgentService['submitExternal']>[0]);
  expect(slash).toMatchObject({state:'queued',followUp:true});
  const now=await service.submitExternal({channel:'discord',externalRef:'chan-1',title:'t',message:'방향 바꿔',idempotencyKey:'d:4',origin:{platform:'telegram',userId:'u1'}} as Parameters<NativeAgentService['submitExternal']>[0]);
  expect(now).toMatchObject({runId:first.runId,steered:true});
  release();
  expect((await service.completion(later.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: 끝나면 정리');
  expect((await service.completion(slash.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: 그다음 보고');
 },60000);

 it('keeps waiting follow-ups across an agentos restart and starts them after the continuation',async()=>{
  const {service,model}=await make();
  const {session,work}=await busy(service,model);
  const later=await send(service,session.id,'>> 재시작 뒤에도');
  await service.drainForRestart({upgradeId:'r-q1',kind:'restart'},{graceMs:50,settleMs:5_000});
  expect((await service.queue(session.id)).items.filter(item=>!item.delivered).map(item=>[item.runId,item.kind])).toEqual([[later.runId,'followUp']]);
  release();await service.close();services.splice(0);
  const {service:second}=await make(false);
  // Still listed (and still cancellable) before anything runs again.
  expect((await second.queue(session.id)).items.map(item=>[item.runId,item.kind,item.text])).toEqual([[later.runId,'followUp','재시작 뒤에도']]);
  await second.resumeAfterRestart('restart');
  expect((await second.completion(later.runId,AbortSignal.timeout(20_000))).finalText).toBe('answered: 재시작 뒤에도');
  const mains=(await second.detail(session.id)).runs.filter(run=>run.sessionId===session.id&&run.parentRunId===null);
  expect(mains.map(run=>run.id).indexOf(later.runId)).toBe(mains.length-1);
  expect(mains.find(run=>run.id===work.runId)!.state).toBe('interrupted');
 },90000);
});

describe('the waiting messages above the web composer',()=>{
 const id='5b0c7c55-1f6b-4b8e-9a43-2f0f6d1c9e01',a='5b0c7c55-1f6b-4b8e-9a43-2f0f6d1c9e02',b='5b0c7c55-1f6b-4b8e-9a43-2f0f6d1c9e03';
 const render=async(items:NativeQueue['items'],initialOpen:boolean,working=true,running=true)=>{
  const {createElement}=await import('react');
  const {renderToStaticMarkup}=await import('react-dom/server');
  const {QueryClient,QueryClientProvider}=await import('@tanstack/react-query');
  const {QueueStrip,queueKey}=await import('../../apps/web/src/agent-chat-queue.tsx');
  const client=new QueryClient();
  client.setQueryData(queueKey(id),{sessionId:id,defaultMode:'steer',running,items});
  return renderToStaticMarkup(createElement(QueryClientProvider,{client},createElement(QueueStrip,{sessionId:id,initialOpen,working})));
 };
 const item=(patch:Partial<NativeQueue['items'][number]>):NativeQueue['items'][number]=>({id:a,runId:a,kind:'followUp',delivered:false,text:'끝나면 요약',sender:null,at:'2026-12-18T00:00:00.000Z',position:0,resumed:false,...patch});
 it('folds to "대기 중 N개"; open, each waiting one can move, be edited or cancelled, a delivered one only shows',async()=>{
  expect(await render([],false)).toBe('');
  const items=[item({id:'steer:9',kind:'steered',delivered:true,text:'방향 바꿔',position:null}),item({}),item({id:b,runId:b,kind:'queued',text:'다른 역할의 메시지',sender:'guest',position:1})];
  const folded=await render(items,false);
  expect(folded).toContain('대기 중 2개');
  expect(folded).toContain('전달 중 1개');
  expect(folded).toContain('aria-expanded="false"');
  expect(folded).not.toContain('끝나면 요약');
  const open=await render(items,true);
  expect(open).toContain('모두 비우기');
  expect(open.match(/>수정<\/button>/g)).toHaveLength(2);
  expect(open.match(/>취소<\/button>/g)).toHaveLength(2);
  expect(open).toMatch(/>전달 중<\/span><span class="chat-queue-text">방향 바꿔/);
  expect(open).toMatch(/data-kind="followUp"[^>]*>끝난 뒤</);
  // The first cannot move up, the last cannot move down.
  expect(open.match(/aria-label="위로"[^>]*disabled=""/g)).toHaveLength(1);
  expect(open.match(/aria-label="아래로"[^>]*disabled=""/g)).toHaveLength(1);
 });
 it('drops the "전달 중" ones once the conversation stopped working (its run ended or was taken over); waiting ones stay',async()=>{
  const steered=item({id:'steer:9',kind:'steered',delivered:true,text:'방향 바꿔',position:null});
  // The run ended: nothing can still be in delivery, whatever an older poll said.
  expect(await render([steered],false,false)).toBe('');
  const ended=await render([steered,item({})],true,false);
  expect(ended).not.toContain('전달 중');
  expect(ended).not.toContain('방향 바꿔');
  expect(ended).toContain('대기 중 1개');
  // The server says no run works any more: the same, even while the page still thinks it is busy.
  expect(await render([steered],false,true,false)).toBe('');
  expect(await render([steered],false,true,true)).toContain('전달 중 1개');
 });
});
