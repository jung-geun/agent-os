import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelStreamRequest} from '@agent-os/contracts';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,withExecutionModes} from '../../apps/control/src/native-agent.ts';
import type {MemoryNote,NativeMemory} from '../../apps/control/src/native-memory.ts';
import {BackgroundJobs,backgroundTools} from '../../apps/control/src/native-async.ts';
import {execLink,type ExecLink} from '../../apps/control/src/native-job-process.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

// Tool calls with background:true: a job id at once, the result put into the run between later steps; jobs list/wait/cancel.
describe('native agent background jobs',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 const gate=()=>{let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});return {hold,release};};
 /** A vault whose search for "slow…" waits for `slow`, and for "never" never returns. */
 function vault(slow:Promise<void>):NativeMemory&{searched:string[]}{
  const searched:string[]=[];
  return {searched,status:()=>({state:'ready',detail:'test'}),remember:async()=>({}),record:async()=>undefined,
   search:async(query:string):Promise<MemoryNote[]>=>{
    searched.push(query);
    if(query==='never')await new Promise(()=>undefined);
    if(query.startsWith('slow'))await slow;
    return query.startsWith('slow')?[{title:'찾은 메모',content:'결과 본문 '+query,kind:'knowledge',date:null}]:[];
   }};
 }
 async function make(model:ReturnType<typeof scriptedModel>,memory?:NativeMemory){
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,projectWakeMs:60,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},...memory?{memory}:{}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }
 const send=(service:NativeAgentService,sessionId:string,message:string)=>service.submit(sessionId,{message,idempotencyKey:randomUUID()});
 const finish=(service:NativeAgentService,runId:string)=>service.completion(runId,AbortSignal.timeout(20_000));
 const until=async(check:()=>boolean,what:string)=>{for(let i=0;i<400;i++){if(check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out waiting for '+what);};
 const jobId=(text:string)=>/background job (j-[0-9a-f]{6})/.exec(text)?.[1];
 const jobEvents=(events:NativeEvent[])=>events.filter(event=>event.type==='run.job').map(event=>event.payload);
 const toolSchema=(request:ModelStreamRequest,name:string)=>((request.context as {tools?:{name:string;parameters?:{properties?:Record<string,unknown>}}[]}).tools??[]).find(tool=>tool.name===name)?.parameters;

 it('tarsus-link starts a call without a record outside the job whose context it inherited',async()=>{
  const jobs=new BackgroundJobs({signal:new AbortController().signal,deliver:()=>true,changed:()=>undefined}),seen:unknown[]=[];
  const tool={name:'exec',label:'exec',description:'exec',parameters:{} as never,execute:async()=>{seen.push(execLink.getStore());return {content:[],details:null};}};
  await execLink.run({token:'other-job'} as ExecLink,async()=>{await jobs.start(tool as never,'call',{command:'true'}).done;});
  expect(seen).toEqual([undefined]);
 });

 it('announces completion without injecting the result, and returns the output by ID',async()=>{
  const search=gate(),step=gate();
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'memory_search',args:{query:'slow 배포 기록',background:true}},{name:'list_dir',args:{path:'.'}}]};
   if(call===1)return {hold:step.hold,tools:[{name:'list_dir',args:{path:'.'}}]};
   if(call===2){
    const notice=userTexts(request).at(-1)??'';
    expect(notice).toMatch(/백그라운드 작업 j-[^ ]+ 완료/);expect(notice).not.toContain('결과 본문');
    return {tools:[{name:'jobs',args:{action:'wait',id:jobId(toolResults(request).find(item=>item.name==='memory_search')!.text)!}}]};
   }
   return {text:toolResults(request).at(-1)!.text};
  });
  const memory=vault(search.hold),service=await make(model,memory),session=await service.createSession({});
  const live:NativeEvent[]=[];service.subscribe(session.id,event=>live.push(event));
  const accepted=await send(service,session.id,'기록 찾으면서 폴더도 봐줘');
  await until(()=>model.requests.length>=2,'the second request');
  // The search is still running, yet the agent already has both results of its first turn and works on.
  const first=toolResults(model.requests[1]!),id=jobId(first.find(item=>item.name==='memory_search')!.text)!;
  expect(id).toMatch(/^j-/);
  expect(first.find(item=>item.name==='list_dir')).toBeDefined();
  expect(memory.searched).toContain('slow 배포 기록');
  search.release();
  await until(()=>live.some(event=>event.type==='run.job'&&event.payload.state==='succeeded'),'the job to finish');
  step.release();
  const result=await finish(service,accepted.runId);
  expect(result.finalText).toContain('결과 본문 slow 배포 기록');
  expect(jobEvents((await service.detail(session.id)).events)).toEqual([
   expect.objectContaining({jobId:id,tool:'memory_search',state:'running'}),
   expect.objectContaining({jobId:id,tool:'memory_search',state:'succeeded',durationMs:expect.any(Number)}),
  ]);
 });

 it('lists jobs and waits for one with jobs, whose result then is not put into the run a second time',async()=>{
  const search=gate();
  let id='';
  const model=scriptedModel((request,call):Turn=>{
   const results=toolResults(request);
   if(call===0)return {tools:[{name:'memory_search',args:{query:'slow 목록',background:true}}]};
   if(call===1){id=jobId(results[0]!.text)!;return {tools:[{name:'jobs',args:{action:'list'}}]};}
   if(call===2)return {tools:[{name:'jobs',args:{action:'wait',id,timeoutMs:20000}}]};
   return {text:results.at(-2)!.text+'\n===\n'+results.at(-1)!.text};
  });
  const service=await make(model,vault(search.hold)),session=await service.createSession({});
  const live:NativeEvent[]=[];service.subscribe(session.id,event=>live.push(event));
  const accepted=await send(service,session.id,'찾아줘');
  await until(()=>live.filter(event=>event.type==='tool.start'&&event.payload.name==='jobs').length===2,'jobs wait to start');
  search.release();
  const result=await finish(service,accepted.runId);
  const [list,wait]=result.finalText!.split('\n===\n');
  expect(list).toMatch(new RegExp(id+'  running  memory_search "slow 목록"'));
  expect(wait).toContain(id+'  succeeded');
  expect(wait).toContain('결과 본문 slow 목록');
  expect(model.requests.flatMap(request=>userTexts(request)).some(text=>text.includes('[AgentOS] 백그라운드 작업'))).toBe(false);
 });

 it('cancels a job with jobs cancel',async()=>{
  const model=scriptedModel((request,call):Turn=>{
   if(call===0)return {tools:[{name:'memory_search',args:{query:'never',background:true}}]};
   if(call===1)return {tools:[{name:'jobs',args:{action:'cancel'}}]};
   return {text:toolResults(request).at(-1)!.text};
  });
  const service=await make(model,vault(Promise.resolve())),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'취소해봐')).runId);
  expect(result.finalText).toMatch(/^Cancelled j-[0-9a-f]{6} \(memory_search "never"\)\.$/);
  expect(jobEvents((await service.detail(session.id)).events).map(item=>item.state)).toEqual(['running','cancelled']);
 });

 it('reminds and cancels with the run when detachedChildren is off',async()=>{
  await f.store.set('native-detached-children.json','off');
  const model=scriptedModel((request,call):Turn=>call===0?{tools:[{name:'memory_search',args:{query:'never',background:true}}]}:{text:'끝냈습니다 ('+call+')'});
  const service=await make(model,vault(Promise.resolve())),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'찾다가 끝내')).runId);
  expect(model.requests).toHaveLength(3);
  expect(userTexts(model.requests[2]!).at(-1)).toContain('[AgentOS] 백그라운드 작업 1개가 아직 실행 중입니다');
  expect(result.state).toBe('succeeded');
  expect(result.finalText).toBe('끝냈습니다 (2)\n\n(끝나지 않은 백그라운드 작업 1개는 실행이 끝나 취소했습니다: memory_search "never")');
  expect(jobEvents((await service.detail(session.id)).events).map(item=>item.state)).toEqual(['running','cancelled']);
 });

 it('keeps a bounded search after the parent ends and wakes its conversation; the next run reads the job',async()=>{
  const search=gate();let id='',waited='';const model=scriptedModel((request,call):Turn=>{
   const results=toolResults(request),last=userTexts(request).at(-1)??'';
   if(last.includes('분리 실행한')){if(results.at(-1)?.name==='jobs'){waited=results.at(-1)!.text;return {text:'continued'};}return {tools:[{name:'jobs',args:{action:'wait',id}}]};}
   if(!call)return {tools:[{name:'memory_search',args:{query:'slow fake',background:true}}]};
   id=jobId(results.at(-1)!.text)!;return {text:'delegated'};
  });
  const service=await make(model,vault(search.hold)),session=await service.createSession({});
  const result=await finish(service,(await send(service,session.id,'찾아줘')).runId);expect(result.finalText).toContain('분리 실행 중 · 백그라운드 1개');
  search.release();await until(()=>!!waited,'wake reads search result');expect(waited).toContain('결과 본문 slow fake');
  expect(jobEvents((await service.detail(session.id)).events)).toEqual(expect.arrayContaining([expect.objectContaining({jobId:id,state:'succeeded',detached:true})]));
 });

 it('keeps the browser\'s own lock for background browser calls, and refuses new jobs once the run is ending',async()=>{
  const log:string[]=[],first=gate();
  let calls=0;
  const browser={name:'browser',label:'browser',description:'Browse.',parameters:{type:'object',properties:{action:{type:'string'}}} as never,
   execute:async()=>{const call=++calls;log.push(call+' start');if(call===1)await first.hold;log.push(call+' end');return {content:[{type:'text' as const,text:'page '+call}],details:null};}};
  const delivered:string[]=[];
  const jobs=new BackgroundJobs({signal:new AbortController().signal,deliver:(_job,text)=>{delivered.push(text);return true;},changed:()=>undefined});
  const [tool]=withExecutionModes([browser]).map(item=>jobs.wrap(item));
  await tool!.execute('a',{action:'open',background:true} as never);
  await tool!.execute('b',{action:'read',background:true} as never);
  await new Promise(resolve=>setTimeout(resolve,20));
  // Both jobs started, but the second browser step waits for the first: they share one page.
  expect(jobs.running()).toHaveLength(2);
  expect(log).toEqual(['1 start']);
  first.release();
  await Promise.all(jobs.list().map(job=>job.done));
  expect(log).toEqual(['1 start','1 end','2 start','2 end']);
  expect(delivered).toHaveLength(2);expect(delivered.every(text=>text.includes('완료')&&!text.includes('page '))).toBe(true);
  expect(await jobs.wait({ids:jobs.list().map(job=>job.id)})).toMatch(/page 1[\s\S]+page 2/);
  // Without background:true the call runs as before (the flag never reaches the tool).
  expect((await tool!.execute('c',{action:'read',background:false} as never)).content).toEqual([{type:'text',text:'page 3'}]);
  expect(jobs.close()).toEqual([]);
  await expect(tool!.execute('d',{action:'read',background:true} as never)).rejects.toThrow('run is ending');
 });

 it('offers background:true on the slow tools of main runs and sub-agents, with the jobs tool and the guide',async()=>{
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((request):Turn=>{
   if(systemPromptOf(request).includes('agent started by AgentOS Agent')){release();return {text:'child done'};}
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'조사'}}]};
   const id=/agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1];
   return results.length===1?{tools:[{name:'wait_agent',args:{runId:id,timeoutMs:20000}}]}:{text:'ok'};
  });
  const service=await make(model,vault(Promise.resolve())),session=await service.createSession({});
  await finish(service,(await send(service,session.id,'시작')).runId);
  await held;
  const main=model.requests[0]!,child=model.requests.find(request=>systemPromptOf(request).includes('agent started by AgentOS Agent'))!;
  for(const request of [main,child]){
   expect(toolNamesOf(request)).toContain('jobs');
   expect(systemPromptOf(request)).toContain('background:true');
   for(const name of ['exec','web_search','web_fetch','memory_search'])expect(toolSchema(request,name)?.properties).toHaveProperty('background');
   // Tools outside the list keep their parameters as they were.
   expect(toolSchema(request,'write_file')?.properties).not.toHaveProperty('background');
  }
  expect(toolNamesOf(main)).toContain('ask_wait');
  expect(toolNamesOf(child)).not.toContain('ask_wait');
  expect([...backgroundTools].sort()).toEqual(['browser','dev_sync','exec','memory_search','read_document','read_pdf','session_search','wait_agent','web_fetch','web_search']);
  // The difference to calls of one response is spelled out for the model.
  expect(systemPromptOf(main)).toContain('a slow call whose result you do not need next can take background:true');
 });
});
