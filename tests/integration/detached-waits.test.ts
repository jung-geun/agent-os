import {createServer,type Server} from 'node:http';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {commandHostPressure} from '../../apps/control/src/exec-admission.ts';
import type {ModelStreamEvent,ModelStreamRequest} from '@agent-os/contracts';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import {ProjectWake,type WorkerResult} from '../../apps/control/src/project-wake.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,toolResults,type Turn} from './native-model.ts';
const gate=()=>{let open!:()=>void;const wait=new Promise<void>(r=>{open=r;});return {open,wait};};
const kid=(r:ModelStreamRequest)=>systemPromptOf(r).includes('agent started by AgentOS');
const spawn=(n:number):Turn=>({tools:Array.from({length:n},(_,i)=>({name:'spawn_agent',args:{role:'task',task:'fake work '+i}}))});

// A loopback model endpoint: the actual Pi driver sends its requests to the server and consumes host stream events.
async function overHttp(model:NativeModels){
 const server=createServer(async(req,res)=>{const stop=new AbortController();res.on('close',()=>stop.abort());try{
  const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));const {id,request}=JSON.parse(Buffer.concat(chunks).toString());
  for await(const event of model.streamApproved(connectionId,id,request,{signal:stop.signal,assertCurrent:async()=>{}}))res.write(JSON.stringify(event)+'\n');res.end();
 }catch{res.destroy();}});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();if(!address||typeof address==='string')throw Error('no port');
 const api:NativeModels={...model,async *streamApproved(_c,id,request,{signal}){
  const response=await fetch('http://127.0.0.1:'+address.port,{method:'POST',body:JSON.stringify({id,request}),signal});
  if(!response.ok)throw Error('fake model failed');for(const line of (await response.text()).trim().split('\n'))yield JSON.parse(line) as ModelStreamEvent;
 }};return {api,server};
}

describe('conversation completion hooks',()=>{
 let f:IntegrationFixture,service:NativeAgentService,server:Server|undefined,session:string;
 // How busy this computer is must not decide when a background command starts (exec-admission.ts).
 beforeEach(async()=>{vi.spyOn(commandHostPressure,'read').mockResolvedValue(false);f=await integrationFixture();});
 afterEach(async()=>{await service?.close();if(server){server.closeAllConnections();await new Promise<void>(r=>server!.close(()=>r()));server=undefined;}await f.close();});
 async function build(decide:(r:ModelStreamRequest)=>Turn,opts:{http?:boolean;maxMs?:number}={}){
  const workspace=join(f.config.home,'workspace');await mkdir(workspace,{recursive:true});const model=scriptedModel(decide);
  let models=model.api;if(opts.http){const http=await overHttp(models);models=http.api;server=http.server;}
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,environment:{kind:'bare_metal',evidence:['fake']},protectedRoots:[],store:f.store,models,audit:async()=>{},projectWakeMs:80,...opts.maxMs?{detachedMaxMs:opts.maxMs}:{}});
  await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});session=(await service.createSession({})).id;return model;
 }
 const send=async(message='start')=>service.submit(session,{message,idempotencyKey:'fake-'+message});
 const end=(id:string)=>service.completion(id,AbortSignal.timeout(15_000));
 const mains=()=>f.db.sql`SELECT id,state,prompt FROM native_runs WHERE session_id=${session} ORDER BY rowid`;
 const children=()=>f.db.sql`SELECT r.state,r.id FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.parent_session_id=${session}`;
 it('HTTP fake model: parent ends, two children finish, one AgentOS message starts the continuation and it collects a full answer',async()=>{
  const slow=gate();let read='';await build(r=>{
   if(kid(r))return {hold:slow.wait,text:'fake child result'};
   const last=userTexts(r).at(-1)??'',results=toolResults(r);
   if(last.includes('분리 실행한 하위')){if(results.at(-1)?.name==='wait_agent'){read=results.at(-1)!.text;return {text:'continued'};}return {tools:[{name:'wait_agent',args:{runId:/\(([0-9a-f-]{36})\)/.exec(last)?.[1]}}]};}
   return results.length?{text:'delegated'}:spawn(2);
  },{http:true});
  expect((await end((await send()).runId)).finalText).toBe('delegated');expect((await children()).map(x=>x.state)).toEqual(['running','running']);slow.open();
  await vi.waitFor(async()=>expect((await mains()).map(x=>x.state)).toEqual(['succeeded','succeeded']),{timeout:15_000});
  expect(read).toContain('fake child result');const [event]=await f.db.sql`SELECT payload FROM native_events WHERE run_id=${String((await mains())[1]!.id)} AND type='run.queued'`;
  expect(event!.payload).toMatchObject({sender:'AgentOS',requester:{kind:'owner'}});
 },30000);
 it('HTTP fake model: rejects foreground sleep, starts it once in background, steers out of jobs wait and wakes on exit',async()=>{
  const waiting=gate();let phase=0,guard='',replyAt=0;
  await build(r=>{
   const last=toolResults(r).at(-1)?.text??'';
   switch(phase++){
    case 0:return {tools:[{name:'exec',args:{command:'sleep 30'}}]};
    // Full mode refuses what its safety check does not clear, so the background start itself runs in auto.
    case 1:guard=last;return {hold:service.setSessionPermissionMode(session,{mode:'auto'}).then(()=>undefined),tools:[{name:'exec',args:{command:'sleep 30',background:true}}]};
    case 2:return {tools:[{name:'jobs',args:{action:'wait',id:/j-[a-f0-9]+/.exec(last)?.[0]}}]};
    case 3:replyAt=Date.now();return {text:userTexts(r).some(t=>t.includes('fake urgent'))?'responded':'missed steer'};
    default:return {text:'wake received'};
   }
  },{http:true});
  await service.setSessionPermissionMode(session,{mode:'full'}); // Scheduling applies even with full owner authority.
  service.subscribe(session,e=>{if(e.type==='tool.start'&&e.payload.name==='jobs')waiting.open();});
  const run=await send();await waiting.wait;expect(guard).toContain('automation_save');const sent=Date.now();expect((await send('fake urgent')).steered).toBe(true);
  expect((await end(run.runId)).finalText).toMatch(/^responded\b/);expect(replyAt-sent).toBeLessThan(1000);
  await vi.waitFor(async()=>expect((await mains()).map(r=>r.state)).toEqual(['succeeded','succeeded']),{timeout:40_000,interval:200});
  const rows=await mains();expect(String(rows[1]!.prompt)).toContain('sleep 30');const events=(await service.detail(session)).events.filter(e=>e.type==='run.job');expect(new Set(events.map(e=>e.payload.jobId)).size).toBe(1);expect(events.at(-1)?.payload.state).toBe('succeeded');
 },55_000);
 it('wakes for a budget handoff with metadata only, then reads its output via the advertised job ID',async()=>{
  await f.store.set('native-foreground-budget.txt','1');let id='',collected='',notice='';
  await build(r=>{
   const last=userTexts(r).at(-1)??'',out=toolResults(r).at(-1);
   if(last.includes('분리 실행한')){if(out?.name==='jobs'){collected=out.text;return {text:'collected'};}notice=last;return {tools:[{name:'jobs',args:{action:'wait',id:/\((j-[a-f0-9]+)\)/.exec(last)?.[1]}}]};}
   if(!out)return {tools:[{name:'exec',args:{command:"printf 'fake-%s\\n' before; sleep 3; printf 'fake-%s\\n' after"}}]};
   id=/작업 (j-[a-f0-9]+)/.exec(out.text)?.[1]??'';return {text:'handed off'};
  });expect((await end((await send()).runId)).finalText).toContain('분리 실행 중');expect(id).toMatch(/^j-/);
  await vi.waitFor(()=>expect(collected).toContain('fake-before\nfake-after'),{timeout:6000});
  expect(notice).toContain(`(${id})`);expect(notice).toContain('jobs action "wait"');expect(notice).not.toMatch(/fake-before|fake-after/);
  await vi.waitFor(async()=>expect((await mains()).map(r=>r.state)).toEqual(['succeeded','succeeded']));
 },12000);
 it('caps synchronous wait_agent; the child itself wakes the conversation once',async()=>{
  await f.store.set('native-foreground-budget.txt','1');const slow=gate();let waited='';
  await build(r=>{if(kid(r))return {hold:slow.wait,text:'fake child finished'};
   if(userTexts(r).at(-1)?.includes('분리 실행한'))return {text:'resumed'};
   const out=toolResults(r).at(-1);if(!out)return spawn(1);
   if(out.name==='spawn_agent')return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(out.text)?.[1],timeoutMs:60000}}]};
   waited=out.text;return {text:'free to reply'};
  });await end((await send()).runId);expect(waited).toContain('아직 진행 중');slow.open();
  await vi.waitFor(async()=>expect((await mains()).map(r=>r.state)).toEqual(['succeeded','succeeded']),{timeout:5000});
 },10000);
 it('wait_agent background returns before completion, delivers through jobs without a second child announcement',async()=>{
  const slow=gate(),step=gate();let job='',collected='';const model=await build(r=>{
   if(kid(r))return {hold:slow.wait,text:'waited result'};
   const results=toolResults(r);if(!results.length)return spawn(1);
   if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1],background:true}}]};
   if(results.length===2){job=results[1]!.text;return {hold:step.wait,tools:[{name:'list_dir',args:{path:'.'}}]};}
   if(results.length===3)return {tools:[{name:'jobs',args:{action:'wait',id:/Started background job (j-[a-f0-9]+)/.exec(job)?.[1]}}]};
   collected=results.at(-1)?.text??'';return {text:'done'};
  });const {runId}=await send();await vi.waitFor(()=>expect(job).toMatch(/Started background job j-/),{timeout:10000});slow.open();
  await vi.waitFor(async()=>expect((await service.detail(session)).events.some(e=>e.type==='run.job'&&e.payload.state==='succeeded')).toBe(true));step.open();await end(runId);
  const texts=model.requests.flatMap(userTexts);const notices=texts.filter(s=>s.includes('백그라운드 작업')&&s.includes('jobs action "wait"'));expect(notices.length).toBeGreaterThan(0);expect(notices.join('\n')).not.toContain('waited result');expect(collected).toContain('waited result');expect(texts.some(s=>s.startsWith('[AgentOS] 하위 에이전트 "'))).toBe(false);
 },20000);
 it('steers a batch into the newer working run as AgentOS, not a chat answer or a third run',async()=>{
  const slow=gate(),working=gate(),seen=gate();await build(r=>{
   if(kid(r))return {hold:slow.wait,text:'fake result'};
   const last=userTexts(r).at(-1)??'';if(last.includes('분리 실행한'))return {text:'handled completion'};
   if(last.includes('new work')){seen.open();return {hold:working.wait,tools:[{name:'list_dir',args:{path:'.'}}]};}
   return toolResults(r).length?{text:'delegated'}:spawn(1);
  });await end((await send()).runId);const next=await send('new work');await seen.wait;slow.open();
  await vi.waitFor(async()=>{const events=(await service.detail(session)).events.filter(e=>e.type==='run.steered'&&e.payload.sender==='AgentOS');expect(events).toHaveLength(1);expect(events[0]!.runId).toBe(next.runId);expect(events[0]!.payload.answer).not.toBe(true);},{timeout:5000});
  working.open();expect((await end(next.runId)).finalText).toBe('handled completion');expect(await mains()).toHaveLength(2);
 });
 it('applies activeAgents to the number left detached across runs',async()=>{
  await f.store.set('native-agent-limits.json',JSON.stringify({activeAgents:2}));const slow=gate();
  await build(r=>kid(r)?{hold:slow.wait,text:'late'}:toolResults(r).length?{text:'delegated'}:spawn(3));
  await service.reloadLimits();await end((await send()).runId);expect((await children()).map(r=>r.state).sort()).toEqual(['cancelled','running','running']);
  await send('/stop');slow.open();
 });
 it.each(['guest','member'] as const)('never leaves a child behind for a %s',async(role)=>{
  const slow=gate();await build(r=>kid(r)?{hold:slow.wait,text:'late'}:toolResults(r).length?{text:'done'}:spawn(1));
  const run=await service.submit(session,{message:'fake request',idempotencyKey:'fake-restricted'},{kind:'discord',userId:'fake-user',manager:false,...role==='guest'?{guest:true}:{}});
  await end(run.runId);const rows=await children();if(role==='member')expect(rows.map(r=>r.state)).toEqual(['cancelled']);else expect(rows).toHaveLength(0);slow.open();
 });
 it('continues an ordinary detached child from suspendedWorkers after an upgrade',async()=>{
  const slow=gate(),decide=(r:ModelStreamRequest):Turn=>kid(r)?{hold:slow.wait,text:'late'}:toolResults(r).length?{text:'delegated'}:spawn(1);
  await build(decide);await end((await send()).runId);const original=session;await service.drainForRestart({upgradeId:'fake-upgrade',kind:'upgrade'},{graceMs:30});
  const saved=JSON.parse((await f.store.get('native-agent-resume.json'))!);expect(saved.workers).toMatchObject([{conversationId:original,deadline:expect.any(Number),requester:{kind:'owner'}}]);
  await service.close();slow.open();await build(r=>({text:kid(r)?'continued child':'read result'}));session=original;await service.resumeAfterRestart('succeeded');
  await vi.waitFor(async()=>expect((await mains()).map(r=>r.state)).toEqual(['succeeded','succeeded']),{timeout:10000});
  expect((await children()).map(r=>r.state).sort()).toEqual(['interrupted','succeeded']);expect(String((await mains())[1]!.prompt)).toContain('continued child');
 });
 it.each(['stop','archive','delete','timeout'])('%s stops detached work',async(action)=>{
  const slow=gate();await build(r=>kid(r)?{hold:slow.wait,text:'late'}:toolResults(r).length?{text:'left running'}:spawn(1),{maxMs:action==='timeout'?150:10000});
  await end((await send()).runId);expect((await children())[0]?.state).toBe('running');
  if(action==='stop')await send('/stop');if(action==='archive')await service.sessionAdmin.setArchived(session,{value:true});if(action==='delete')await service.sessionAdmin.delete(session,{confirm:true});
  await vi.waitFor(async()=>expect((await children()).map(r=>r.state)).toEqual(action==='delete'?[]:[action==='timeout'?'interrupted':'cancelled']),{timeout:5000});
  if(action!=='timeout'){await new Promise(r=>setTimeout(r,200));expect((await mains()).filter(r=>String(r.prompt).startsWith('[AgentOS]'))).toHaveLength(0);}slow.open();
 },30_000);
});

it('coalesces later completions inside the minimum conversation wake interval; cancel drops a pending wake',async()=>{
 vi.useFakeTimers();const times:number[]=[],wake=new ProjectWake({wakeable:()=>true,queued:async()=>false,working:()=>0,requesterOf:async()=>({kind:'owner'}),notify:async()=>{times.push(Date.now());return 'queued';},onError:e=>{throw e;}},{debounceMs:100});
 const done=(id:string)=>wake.workerDone({runId:id,parentRunId:'parent',conversationId:'fake',title:id,state:'succeeded',finalText:'result',errorMessage:null} satisfies WorkerResult);
 try{done('a');await vi.advanceTimersByTimeAsync(100);done('b');await vi.advanceTimersByTimeAsync(120);done('c');expect(times).toHaveLength(1);await vi.advanceTimersByTimeAsync(180);expect(times[1]!-times[0]!).toBe(300);done('d');wake.cancel('fake');await vi.advanceTimersByTimeAsync(1000);expect(times).toHaveLength(2);}finally{wake.close();vi.useRealTimers();}
});

it('notes one mixed batch when a run is queued, without inlining detached job bodies',async()=>{
 vi.useFakeTimers();
 const notify=vi.fn<(id:string,text:string,options:{wake:boolean})=>Promise<'noted'>>(async()=> 'noted');
 const wake=new ProjectWake({wakeable:()=>true,queued:async()=>true,working:()=>0,requesterOf:async()=>({kind:'owner'}),notify,onError:e=>{throw e;}},{debounceMs:100});
 const worker:WorkerResult={runId:'worker',parentRunId:'parent',conversationId:'fake',title:'Worker',state:'succeeded',finalText:'worker preview',errorMessage:null};
 const job={...worker,runId:'parent:j-abc123',jobId:'j-abc123',title:'Job',state:'failed',finalText:null,errorMessage:'private job error'};
 try{
  wake.workerDone(worker);wake.workerDone(job);wake.workerDone(job);
  wake.workerDone({...job,runId:'parent:j-def456',jobId:'j-def456',state:'succeeded',finalText:'private job output',errorMessage:null});
  await vi.advanceTimersByTimeAsync(99);expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);await wake.flush();expect(notify).toHaveBeenCalledTimes(1);
  const [id,text,options]=notify.mock.calls[0]!;
  expect(id).toBe('fake');expect(options.wake).toBe(false);
  expect(text).toContain('worker preview');expect(text).toContain('wait_agent');expect(text).toContain('jobs action "wait"');
  expect(text.match(/\(j-abc123\)/g)).toHaveLength(1);expect(text).toContain('(j-def456)');expect(text).not.toMatch(/private job|parent:j-/);
 }finally{wake.close();vi.useRealTimers();}
});
