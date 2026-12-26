import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {lineFilter,MonitorFeed,type MonitorBatch,type MonitorDelivery,type MonitorInput,type MonitorTimes,type MonitorView} from '../../apps/control/src/native-monitor.ts';
import {LifecycleHooks} from '../../apps/control/src/lifecycle-hooks.ts';
import {isQuietWake,wakeLine,wakeOf,wakeReport} from '@agent-os/contracts/native-wake';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,userTexts,type Turn} from './native-model.ts';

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
 it('delivers only what the filter matches, refuses a broken one and stops one that never ends',async()=>{
  const {item,batches,views}=feed({filter:'ERROR|DONE'});
  item.push('info a\nERROR b\ninfo c\nDONE\n');await second();
  expect(batches).toEqual([{text:'ERROR b\nDONE',lines:2}]);expect(views.at(-1)).toMatchObject({lines:2,delivered:2,batches:1,throttled:false,tail:'ERROR b\nDONE'});
  expect(()=>lineFilter('(')).toThrow(/not a valid regular expression/);
  const slow=feed({filter:'^(a+)+$'});
  slow.item.push('a'.repeat(60)+'!\n');await second();
  expect(slow.stops).toHaveLength(1);expect(slow.batches).toEqual([]);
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
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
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
   ?{tools:[{name:'exec',args:{command:'while [ ! -f go ]; do sleep 0.05; done; echo first; while [ ! -f go2 ]; do sleep 0.05; done; echo second; sleep 0.6',monitor:{}}}]}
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
  expect(runs[1]!.wake!.name).toMatch(/^monitor "while/);
  expect(runs[1]!.prompt).toContain('\nfirst\n');expect(runs[2]!.prompt).toContain('\nsecond\n');expect(runs[3]!.prompt).toContain('명령이 끝나 모니터도 끝났습니다 · 맞은 줄 2 · 전달 2');
  expect(model.requests).toHaveLength(5);
 },60_000);

 it('stops waking after the conversation\'s limit, once said, until a person writes again',async()=>{
  const {service,session}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'for i in 1 2 3 4 5 6; do sleep 0.7; echo line $i; done; sleep 20',monitor:{}}}]}:{text:'ok'},{batchMs:100,sessionWakes:2});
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
  const {service,session}=await make((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command:'sleep 20',background:true}},{name:'exec',args:{command:'tail -f x',monitor:{}}}]}:{text:'ok'});
  service.automationInfo={nameOf:()=>undefined,sessionCrons:id=>id===session.id?[{id:'c1',schedule:'0 9 * * 1-5',recurring:true,prompt:'p'.repeat(1200)}]:[]};
  await writeFile(join(workspace,'x'),'');
  await service.completion((await send(service,session.id,'시작')).runId,AbortSignal.timeout(20_000));
  const input=JSON.parse(await readFile(heard,'utf8')) as {background_tasks:Record<string,unknown>[];session_crons:Record<string,unknown>[]};
  expect(input.background_tasks).toEqual([
   {id:expect.stringMatching(/^j-/),type:'shell',status:'running',description:'exec "sleep 20"',command:'sleep 20'},
   {id:expect.stringMatching(/^j-/),type:'monitor',status:'running',description:'monitor "tail -f x"',command:'tail -f x'}]);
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
