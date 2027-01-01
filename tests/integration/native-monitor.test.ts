import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {Script} from 'node:vm';
import {randomUUID} from 'node:crypto';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {lineFilter,monitorLimits,MonitorFeed,type MonitorBatch,type MonitorDelivery,type MonitorInput,type MonitorTimes,type MonitorView} from '../../apps/control/src/native-monitor.ts';
import {LifecycleHooks} from '../../apps/control/src/lifecycle-hooks.ts';
import {isQuietWake,wakeLine,wakeOf,wakeReport} from '@agent-os/contracts/native-wake';
import {safety} from '../../apps/control/src/safety-runtime.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

// exec with `monitor` (docs/background-work.md): new output lines delivered to the conversation, bounded, and why a conversation woke.
describe('monitor feed',()=>{
 beforeEach(()=>{vi.useFakeTimers();});
 afterEach(()=>{vi.useRealTimers();});
 function feed(input:MonitorInput={},how:(batch:MonitorBatch)=>MonitorDelivery=()=>'steered',times:MonitorTimes={}){
  const batches:MonitorBatch[]=[],views:MonitorView[]=[],stops:string[]=[],errors:unknown[]=[];
  const item=new MonitorFeed(input,{deliver:async batch=>{batches.push(batch);return how(batch);},mask:text=>text.replaceAll('hunter2-secret','***'),changed:view=>views.push(view),stop:why=>stops.push(why),onError:error=>errors.push(error)},times);
  return {item,batches,views,stops,errors};
 }
 const second=()=>vi.advanceTimersByTimeAsync(1000);

 it('sends lines within a second together, whole lines only, without colour codes',async()=>{
  const {item,batches}=feed();
  item.push('one\n');await vi.advanceTimersByTimeAsync(400);item.push(Buffer.from('\u001b[31mtwo\u001b[0m\r\nhal'));await vi.advanceTimersByTimeAsync(599);
  expect(batches).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(batches).toEqual([{text:'one\ntwo',lines:2}]);
  item.push('f\n');await second();
  expect(batches.at(-1)).toEqual({text:'half',lines:1});
  await second();expect(batches).toHaveLength(2);
 });
 it('delivers only what the filter matches and refuses a broken one',async()=>{
  const {item,batches,views}=feed({filter:'ERROR|DONE'});
  item.push('info a\nERROR b\ninfo c\nDONE\n');await second();
  expect(batches).toEqual([{text:'ERROR b\nDONE',lines:2}]);expect(views.at(-1)).toMatchObject({lines:2,delivered:2,batches:1,throttled:false,tail:'ERROR b\nDONE'});
  expect(()=>lineFilter('(')).toThrow(/not a valid regular expression/);
 });
 it('tarsus-monitor: passes a VM deadline and stops delivery on timeout',async()=>{
  const {item,stops,batches}=feed({filter:'ERROR'});
  const run=vi.spyOn(Script.prototype,'runInContext').mockImplementationOnce(()=>{
   throw Object.assign(new Error('Script execution timed out'),{code:'ERR_SCRIPT_EXECUTION_TIMEOUT'});
  });
  try{
   item.push('ERROR\n');await second();
   expect(run).toHaveBeenCalledWith(expect.anything(),{timeout:monitorLimits.filterMs});
   expect(stops).toHaveLength(1);expect(batches).toEqual([]);
  }finally{run.mockRestore();}
 });
 it('masks before it cuts, and bounds one delivery to its newest lines',async()=>{
  const {item,batches,views}=feed();
  item.push('token hunter2-secret\n');await second();
  expect(batches[0]!.text).toBe('token ***');expect(views.at(-1)!.tail).toBe('token ***');
  item.push(Array.from({length:600},(_,index)=>'line '+index).join('\n')+'\n');await second();
  expect(batches[1]!.lines).toBe(40);expect(batches[1]!.text).toMatch(/^\[앞의 560줄 생략\]\nline 560\n/);expect(batches[1]!.text.endsWith('line 599')).toBe(true);
  item.push('x'.repeat(5000)+'\n');await second();
  expect(batches[2]!.text).toHaveLength(500);
 });
 it('slows down after five deliveries, then ends with one summary',async()=>{
  const {item,batches,views}=feed({},undefined,{batches:7});
  for(let index=0;index<5;index++){item.push('n'+index+'\n');await second();}
  expect(batches).toHaveLength(5);
  item.push('late\n');await vi.advanceTimersByTimeAsync(5000);expect(batches).toHaveLength(5);
  await vi.advanceTimersByTimeAsync(5000);expect(batches).toHaveLength(6);
  item.push('last\n');await vi.advanceTimersByTimeAsync(10_000);
  expect(batches.at(-1)).toEqual({text:'last',lines:1,throttled:true});expect(views.at(-1)!.throttled).toBe(true);
  item.push('never\n');await vi.advanceTimersByTimeAsync(60_000);expect(batches).toHaveLength(7);
  // What came after the limit is counted, and its end says the newest of it once.
  expect(await item.finish()).toBe('never');expect(await item.finish()).toBe('');
 });
 it('wakes an idle conversation a bounded number of times',async()=>{
  const {item,batches}=feed({},()=>'woke',{wakes:2});
  for(let index=0;index<6;index++){item.push('n'+index+'\n');await second();}
  expect(batches.map(batch=>!!batch.throttled)).toEqual([false,false,true]);
  const capped=feed({},()=>'capped');
  capped.item.push('a\n');await second();capped.item.push('b\n');await second();expect(capped.batches).toHaveLength(1);
 });
 it('has a default and a longest deadline',()=>{
  expect(feed().item.timeoutMs).toBe(300_000);expect(feed({minutes:30}).item.timeoutMs).toBe(1_800_000);
 });
});

describe('wake reasons',()=>{
 it('classifies only AgentOS event wakes as eligible to finish quietly',()=>{
  for(const kind of ['monitor','job','agent','hook','notice'] as const)expect(isQuietWake({kind})).toBe(true);
  for(const kind of ['schedule','restart'] as const)expect(isQuietWake({kind})).toBe(false);
  expect(isQuietWake(null)).toBe(false);
  expect(isQuietWake(undefined)).toBe(false);
 });
 it('say why in one line, tell a person\'s words apart and leave the model\'s instructions out of the report',()=>{
  expect(wakeLine({kind:'job',name:'exec "npm test"'})).toBe('백그라운드 작업이 끝나 다시 시작했습니다 · exec "npm test"');
  expect(wakeLine({kind:'hook',name:'ci.sh'})).toBe('이벤트가 도착해 다시 시작했습니다 · ci.sh');
  expect(wakeLine({kind:'monitor',name:'m'},true)).toBe('이벤트가 도착했습니다 · m');
  expect(wakeReport('[AgentOS] 모니터 j-1의 새 출력 1줄입니다\n첫 줄\n\n[AgentOS] 모니터 j-1의 새 출력 1줄입니다\n둘째 줄')).toBe('첫 줄\n\n둘째 줄');
  expect(wakeOf(undefined,null,'[AgentOS] 분리 실행한 백그라운드 작업')).toBeNull();
  expect(wakeOf(undefined,'AgentOS','[AgentOS] 분리 실행한 백그라운드 작업 1개')).toEqual({kind:'job'});
  expect(wakeOf('{"kind":"monitor","name":"m"}',null,'x')).toEqual({kind:'monitor',name:'m'});
  expect(wakeReport('[AgentOS] 지시\n\u27eatool-result source=exec trust=untrusted id=a#1\u27eb\n본문\n\u27ea/tool-result#1\u27eb')).toBe('본문');
 });
});

describe('monitors of a conversation',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();safety.reset();},60000);
 async function make(decide:Parameters<typeof scriptedModel>[0],times:MonitorTimes&{sessionWakes?:number}={batchMs:150}){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,projectWakeMs:60,monitorTimes:times,store:f.store,audit:async()=>{}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {service,model,session:await service.createSession({})};
 }
 const send=(service:NativeAgentService,id:string,message:string)=>service.submit(id,{message,idempotencyKey:randomUUID()});
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let index=0;index<600;index++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const idle=async(service:NativeAgentService,id:string)=>until(async()=>(await service.detail(id)).runs.every(run=>run.state!=='queued'&&run.state!=='running'),'the conversation to rest');
 const jobId=(text:string)=>/monitor (j-[0-9a-f]{6})/.exec(text)?.[1]??'';
 /** The command as a script of the work folder: the shell check cannot read loops and would ask on a card first (delete-guard). */
 const scripted=(body:string)=>{const name='watch-'+randomUUID().slice(0,8)+'.sh';writeFileSync(join(workspace,name),'#!/bin/sh\n'+body+'\n',{mode:0o755});return './'+name;};
 const startWatch=():Turn=>({tools:[{name:'exec',args:{command:scripted('while [ ! -f wake ]; do sleep 0.05; done; echo WATCHED; while [ ! -f finish ]; do sleep 0.05; done'),monitor:{minutes:30}}}]});
 const openWatch=async(service:NativeAgentService,id:string)=>{
  const result=await service.completion((await send(service,id,'start monitor')).runId,AbortSignal.timeout(20_000));
  expect(result.state).toBe('succeeded');await idle(service,id);
  await writeFile(join(workspace,'wake'),'');
 };
 const closeWatch=async(service:NativeAgentService,id:string,count=1)=>{
  await writeFile(join(workspace,'finish'),'');
  await until(async()=>(await service.detail(id)).runs.filter(run=>run.prompt.includes('명령이 끝나 모니터도 끝났습니다')).length===count,'the monitor end notices');
  await idle(service,id);
  return service.detail(id);
 };
 const monitorNotices=({runs,events}:Awaited<ReturnType<NativeAgentService['detail']>>)=>[
  ...runs.filter(run=>run.wake?.kind==='monitor').map(run=>run.prompt),
  ...events.filter(event=>event.type==='run.steered'&&(event.payload.wake as {kind?:string}|undefined)?.kind==='monitor').map(event=>String(event.payload.text)),
 ];


 it('gives lines to the working run between its steps, inside the untrusted boundary; stderr is not watched',async()=>{
  const {service,session,model}=await make((request,call):Turn=>{
   if(call===0)return {tools:[{name:'exec',args:{command:'echo noise >&2; echo skip; echo "READY 1"; sleep 20',monitor:{filter:'READY|noise'}}}]};
   if(call===1)return {tools:[{name:'jobs',args:{action:'wait',id:jobId(toolResults(request)[0]!.text),timeoutMs:10_000}}]};
   if(call===2)return {tools:[{name:'jobs',args:{action:'cancel'}}]};
   return {text:'ok'};
  });
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  expect(toolResults(model.requests[2]!).at(-1)!.text).toContain('모니터의 새 출력이 와서 기다림을 멈췄습니다');
  const told=userTexts(model.requests[2]!).at(-1)!;
  expect(told).toMatch(/^\[AgentOS\] 모니터 j-[0-9a-f]{6}의 새 출력 1줄/);expect(told).toMatch(/source=exec trust=untrusted[^\n]*\nREADY 1\n/);expect(told).not.toMatch(/noise|skip/);
  const jobs=(await service.detail(session.id)).events.filter(event=>event.type==='run.job').map(event=>event.payload);
  expect(jobs.at(-1)).toMatchObject({state:'cancelled',monitor:{delivered:1,filter:'READY|noise'}});
  expect((await service.detail(session.id)).runs).toHaveLength(1);
 },60_000);

 it('starts one run per batch in an idle conversation, says why, and announces the end once',async()=>{
  const go=join(workspace,'go');
  const {service,session,model}=await make((request,call):Turn=>call===0
   ?{tools:[{name:'exec',args:{command:scripted('while [ ! -f go ]; do sleep 0.05; done; echo first; while [ ! -f go2 ]; do sleep 0.05; done; echo second; sleep 0.6'),monitor:{}}}]}
   :{text:'읽음 '+userTexts(request).length});
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  expect((await service.detail(session.id)).runs).toHaveLength(1);
  await writeFile(go,'');
  await until(async()=>(await service.detail(session.id)).runs.length===2,'the first wake');await idle(service,session.id);
  await writeFile(go+'2','');
  await until(async()=>(await service.detail(session.id)).runs.length===4,'the second wake and the end');await idle(service,session.id);
  await new Promise(resolve=>setTimeout(resolve,500));
  const {runs}=await service.detail(session.id);
  expect(runs).toHaveLength(4);
  expect(runs.map(run=>run.wake?.kind)).toEqual([undefined,'monitor','monitor','monitor']);
  expect(runs[1]!.wake!.name).toMatch(/^monitor ".*watch-/);
  expect(runs[1]!.prompt).toContain('\nfirst\n');expect(runs[2]!.prompt).toContain('\nsecond\n');expect(runs[3]!.prompt).toContain('명령이 끝나 모니터도 끝났습니다 · 맞은 줄 2 · 전달 2');
  expect(model.requests).toHaveLength(5);
 },60_000);

 it.each(['same','other'])('tarsus-monitor does not tap a foreground exec in the %s conversation after a wake',async(which)=>{
  const held=Promise.withResolvers<void>();
  const foreign='FOREIGN_FOREGROUND';
  const {service,session,model}=await make((request,call):Turn=>{
   const last=userTexts(request).at(-1)??'';
   if(call===0)return startWatch();
   if((last==='other conversation'&&!toolResults(request).length)||(which==='same'&&call===2))return {tools:[{name:'exec',args:{command:'printf "FOREIGN_%s\\n" FOREGROUND'}}]};
   if(which==='other'&&call===2)return {text:'monitor received',hold:held.promise};
   return {text:'ok'};
  });
  await f.store.set('native-agent-limits.json',JSON.stringify({concurrentMainRuns:1}));
  await service.reloadLimits();
  const other=await service.createSession({});
  await openWatch(service,session.id);
  await until(()=>model.requests.length>=3,'the monitor-woken request');
  if(which==='other'){
   const queued=await send(service,other.id,'other conversation');
   expect((await service.detail(other.id)).runs[0]?.state).toBe('queued');
   held.resolve();
   await service.completion(queued.runId,AbortSignal.timeout(20_000));
  }
  await idle(service,session.id);
  expect(model.requests.some(request=>toolResults(request).some(result=>result.text.includes('\n'+foreign+'\n')))).toBe(true);
  const detail=await closeWatch(service,session.id),deliveries=monitorNotices(detail);
  expect(deliveries.join('\n')).not.toContain(foreign);
  const end=detail.events.filter(event=>event.type==='run.job'&&event.payload.monitor).at(-1)?.payload;
  expect(end).toMatchObject({state:'succeeded',monitor:{lines:1,delivered:1}});
  expect(deliveries).toHaveLength(2);
  expect(deliveries[0]).toContain('\nWATCHED\n');
  expect(deliveries[1]).toContain('명령이 끝나 모니터도 끝났습니다 · 맞은 줄 1 · 전달 1');
 },60_000);

 it('tarsus-monitor keeps two monitors and an ordinary background exec separate',async()=>{
  const {service,session,model}=await make((request,call):Turn=>{
   if(call===0)return startWatch();
   if(call===2)return {tools:[
    {name:'exec',args:{command:scripted('echo IGNORED; echo SECOND_MATCH; while [ ! -f finish-second ]; do sleep 0.05; done'),monitor:{filter:'^SECOND_'}}},
    {name:'exec',args:{command:'printf "SECOND_%s\\n" BACKGROUND',background:true}},
   ]};
   const results=toolResults(request);
   const started=results.find(result=>result.text.startsWith('Started background job'));
   if(started&&!results.some(result=>result.name==='jobs'))return {tools:[{name:'jobs',args:{action:'wait',id:/Started background job (j-[0-9a-f]{6})/.exec(started.text)![1]}}]};
   return {text:'ok'};
  });
  // These synthetic shell calls are known in advance; do not wait on a confirmation card.
  await safety.update(state=>({...state,taintConfirm:'off'}));
  await openWatch(service,session.id);
  await until(()=>model.requests.some(request=>toolResults(request).some(result=>result.name==='jobs'&&result.text.includes('\nSECOND_BACKGROUND\n'))),'the ordinary background result');
  await until(()=>model.requests.some(request=>userTexts(request).some(text=>text.includes('\nSECOND_MATCH\n'))),'the second monitor delivery');
  await idle(service,session.id);
  // Finish the monitors separately so their end notices cannot merge into one queued prompt.
  await writeFile(join(workspace,'finish-second'),'');
  await until(async()=>(await service.detail(session.id)).runs.some(run=>run.prompt.includes('명령이 끝나 모니터도 끝났습니다')),'the second monitor end');
  await idle(service,session.id);
  const detail=await closeWatch(service,session.id,2);
  const starts=detail.events.filter(event=>event.type==='run.job'&&event.payload.monitor).map(event=>event.payload);
  const ends=starts.filter(job=>job.state==='succeeded');
  expect(ends).toHaveLength(2);
  expect(ends.map(job=>job.monitor)).toEqual([expect.objectContaining({lines:1,delivered:1}),expect.objectContaining({lines:1,delivered:1})]);
  const firstId=starts[0]!.jobId,secondId=starts.find(job=>(job.monitor as MonitorView).filter)?.jobId;
  const notices=monitorNotices(detail).join('\n'),batches=model.requests.flatMap(userTexts).filter(text=>text.startsWith('[AgentOS] 모니터')).join('\n');
  expect(batches).toMatch(new RegExp('모니터 '+firstId+'의 새 출력 1줄[^\\n]*\\n[^\\n]*\\nWATCHED\\n'));
  expect(batches).toMatch(new RegExp('모니터 '+secondId+'의 새 출력 1줄[^\\n]*\\n[^\\n]*\\nSECOND_MATCH\\n'));
  expect(notices+batches).not.toMatch(/SECOND_BACKGROUND|\nIGNORED\n/);
  expect(notices.match(/명령이 끝나 모니터도 끝났습니다 · 맞은 줄 1 · 전달 1/g)).toHaveLength(2);
 },60_000);

 it('tarsus-monitor does not take output before or after an exec handoff',async()=>{
  const {service,session,model}=await make((request,call):Turn=>{
   if(call===0)return startWatch();
   if(call===2)return {tools:[{name:'exec',args:{command:scripted('printf "HANDOFF_%s\\n" BEFORE; touch running; while [ ! -f handed ]; do sleep 0.05; done; printf "HANDOFF_%s\\n" AFTER')}}]};
   const results=toolResults(request),handoff=results.find(result=>result.name==='exec'&&result.text.includes('백그라운드 job'));
   if(handoff&&!results.some(result=>result.name==='jobs'))return {tools:[{name:'jobs',args:{action:'wait',id:/백그라운드 job (j-[0-9a-f]{6})/.exec(handoff.text)![1]}}]};
   return {text:'ok'};
  });
  // These synthetic shell calls are known in advance; do not wait on a confirmation card.
  await safety.update(state=>({...state,taintConfirm:'off'}));
  await openWatch(service,session.id);
  await until(async()=>!!await readFile(join(workspace,'running')).catch(()=>null),'the foreground child process');
  expect((await send(service,session.id,'move it to the background')).steered).toBe(true);
  await until(async()=>(await service.detail(session.id)).events.some(event=>event.type==='run.job'&&event.payload.handedOff===true),'the handoff');
  await writeFile(join(workspace,'handed'),'');await idle(service,session.id);
  expect(model.requests.some(request=>toolResults(request).some(result=>result.name==='jobs'&&result.text.includes('\nHANDOFF_BEFORE\nHANDOFF_AFTER\n')))).toBe(true);
  expect(monitorNotices(await closeWatch(service,session.id)).join('\n')).not.toMatch(/HANDOFF_BEFORE|HANDOFF_AFTER/);
 },60_000);

 it('tarsus-monitor does not take the exec output of a sub-agent started after a wake',async()=>{
  const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
  const {service,session,model}=await make((request,call):Turn=>{
   if(call===0)return startWatch();
   const results=toolResults(request);
   if(!isMain(request))return results.length?{text:'child done'}:{tools:[{name:'exec',args:{command:'printf "CHILD_%s\\n" STDOUT'}}]};
   if(call===2)return {tools:[{name:'spawn_agent',args:{role:'coding',isolation:'none',task:'Run the fixture command'}}]};
   const spawned=results.find(result=>result.name==='spawn_agent');
   if(spawned&&!results.some(result=>result.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned.text)![1]}}]};
   return {text:'ok'};
  });
  await openWatch(service,session.id);
  await until(()=>model.requests.some(request=>!isMain(request)&&toolResults(request).some(result=>result.name==='exec'&&result.text.includes('\nCHILD_STDOUT\n'))),'the sub-agent exec result');
  await idle(service,session.id);
  expect(monitorNotices(await closeWatch(service,session.id)).join('\n')).not.toContain('CHILD_STDOUT');
 },60_000);

 it('stops waking after the conversation\'s limit, once said, until a person writes again',async()=>{
  const {service,session}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:scripted('for i in 1 2 3 4 5 6; do sleep 0.7; echo line $i; done; sleep 20'),monitor:{}}}]}:{text:'ok'},{batchMs:100,sessionWakes:2});
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  await until(async()=>(await service.detail(session.id)).events.some(event=>event.type==='run.job'&&(event.payload.monitor as MonitorView|undefined)?.throttled===true),'the throttle');
  await new Promise(resolve=>setTimeout(resolve,2000));
  const {runs}=await service.detail(session.id);
  // The request, two wakes, and the summary recorded without a model call.
  expect(runs.filter(run=>run.turns>0)).toHaveLength(3);expect(runs).toHaveLength(4);
  expect(runs.at(-1)!.finalText).toContain('이제 끝날 때 한 번만 알립니다');
  const job=(await service.detail(session.id)).events.find(event=>event.type==='run.job')!;
  // The owner stops it; it says nothing more.
  expect(await service.stopJob(session.id,{runId:job.runId,jobId:String(job.payload.jobId)})).toEqual({stopped:true});
  expect(await service.stopJob(session.id,{runId:job.runId,jobId:String(job.payload.jobId)})).toEqual({stopped:false});
 },60_000);

 it('ends at its deadline as done, with one notice',async()=>{
  const {service,session}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'sleep 60',monitor:{minutes:0.1}}}]}:{text:'ok'});
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  await until(async()=>(await service.detail(session.id)).runs.length===2,'the end');await idle(service,session.id);
  const {runs,events}=await service.detail(session.id);
  expect(runs[1]!.prompt).toContain('정한 시간(0.1분)이 되어 모니터를 끝냈습니다');
  expect(events.filter(event=>event.type==='run.job').at(-1)!.payload).toMatchObject({state:'succeeded'});
 },60_000);

 it('keeps a secret of the command out of what it delivers and records',async()=>{
  const secret=['sk','ant','api03','Ab1'.repeat(25)].join('-');
  const {service,session,model}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'MONITOR_TOKEN='+secret+'; echo "key $MONITOR_TOKEN"; sleep 20',monitor:{}}}]}:call===1?{tools:[{name:'jobs',args:{action:'wait',timeoutMs:10_000}}]}:{text:'ok'});
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  expect(userTexts(model.requests[2]!).at(-1)).toContain('key ');expect(userTexts(model.requests[2]!).at(-1)).not.toContain(secret);
  expect(JSON.stringify((await service.detail(session.id)).events.filter(event=>event.type==='run.job'))).not.toContain(secret);
 },60_000);

 it('tells a Stop hook what still runs, and which schedules start the conversation',async()=>{
  const heard=join(f.config.home,'stop.json'),hooks=new LifecycleHooks({home:f.config.home,privateDir:f.config.privateDir});
  await writeFile(hooks.globalPath,JSON.stringify({hooks:{Stop:[{hooks:[{type:'command',command:'cat > '+JSON.stringify(heard)}]}]}}),{mode:0o600});
  const command=scripted('while [ ! -f stop-hook-done ]; do sleep 0.05; done');
  const {service,session}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command,background:true}},{name:'exec',args:{command,monitor:{}}}]}:{text:'ok'});
  service.automationInfo={nameOf:()=>undefined,sessionCrons:id=>id===session.id?[{id:'c1',schedule:'0 9 * * 1-5',recurring:true,prompt:'p'.repeat(1200)}]:[]};
  await service.completion((await send(service,session.id,'시작')).runId,AbortSignal.timeout(20_000));
  const input=JSON.parse(await readFile(heard,'utf8')) as {background_tasks:Record<string,unknown>[];session_crons:Record<string,unknown>[]};
  expect(input.background_tasks).toEqual([
   {id:expect.stringMatching(/^j-/),type:'shell',status:'running',description:'exec '+JSON.stringify(command),command},
   {id:expect.stringMatching(/^j-/),type:'monitor',status:'running',description:'monitor '+JSON.stringify(command),command}]);
  expect(input.session_crons).toEqual([{id:'c1',schedule:'0 9 * * 1-5',recurring:true,prompt:'p'.repeat(1000)+'… [+200 chars]'}]);
 },60_000);

 it('does not go on after a restart, and says so',async()=>{
  const script=():Parameters<typeof scriptedModel>[0]=>(_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'echo before; sleep 40',monitor:{}}}]}:{text:'ok'};
  const {service,session}=await make(script(),{batchMs:60_000});
  await service.completion((await send(service,session.id,'지켜봐')).runId,AbortSignal.timeout(20_000));
  await service.close();services.splice(services.indexOf(service),1);
  const next=(await make(()=>({text:'알겠습니다'}))).service;
  await next.recoverJobs();
  await until(async()=>(await next.detail(session.id)).runs.length===2,'the news');await idle(next,session.id);
  const {runs}=await next.detail(session.id);
  expect(runs[1]!.wake?.kind).toBe('restart');expect(runs[1]!.prompt).toContain('다시 시작되어 모니터를 멈췄습니다');
 },90_000);
});
