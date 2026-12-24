import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,sequentialTools,withExecutionModes} from '../../apps/control/src/native-agent.ts';
import {withFileLock} from '../../apps/control/src/native-agent-tools.ts';
import {agentLimitsFile} from '../../apps/control/src/native-limits.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

// Independent tool calls of one response run at the same time; writes to one file and the spawn limits still hold.
describe('native agent parallel tool calls',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:Parameters<typeof scriptedModel>[0]){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {service,model};
 }
 const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');

 it('lets every tool run beside the others (a waiting question is refused beside them instead), and runs browser steps one at a time by their own lock',async()=>{
  const log:string[]=[];
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const fake=(name:string,wait=false)=>({name,label:name,description:'',parameters:{} as never,execute:async(id:string)=>{log.push(id+' start');if(wait)await gate;log.push(id+' end');return {content:[],details:null};}});
  const tools=withExecutionModes([fake('read_file'),fake('exec'),fake('todo_write'),fake('wait_agent'),fake('browser',true),fake('ask_user'),fake('agentos_upgrade')]);
  expect(Object.fromEntries(tools.map(tool=>[tool.name,tool.executionMode]))).toEqual({read_file:'parallel',exec:'parallel',todo_write:'parallel',wait_agent:'parallel',browser:'parallel',ask_user:'parallel',agentos_upgrade:'parallel'});
  // ask_user goes beside other calls: each call waits for its own answer, or returns at once with wait:false (native-ask-inloop.test.ts).
  expect([...sequentialTools]).toEqual([]);
  const browser=tools.find(tool=>tool.name==='browser')!;
  const first=browser.execute('b1',{} as never),second=browser.execute('b2',{} as never);
  await new Promise(resolve=>setTimeout(resolve,20));
  // The second browser step waits for the first, since they share one page.
  expect(log).toEqual(['b1 start']);
  release();await Promise.all([first,second]);
  expect(log).toEqual(['b1 start','b1 end','b2 start','b2 end']);
 });

 it('serialises work on one file while other files go ahead',async()=>{
  const order:string[]=[];
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const first=withFileLock('/a',async()=>{order.push('a1 start');await gate;order.push('a1 end');});
  const second=withFileLock('/a',async()=>{order.push('a2');});
  const other=withFileLock('/b',async()=>{order.push('b');});
  await other;
  expect(order).toEqual(['a1 start','b']);
  release();await Promise.all([first,second]);
  expect(order).toEqual(['a1 start','b','a1 end','a2']);
  // A failed write does not block the next one.
  await expect(withFileLock('/a',async()=>{throw new Error('boom');})).rejects.toThrow('boom');
  await expect(withFileLock('/a',async()=>'ok')).resolves.toBe('ok');
 });

 it('runs one response\'s edits of the same file in turn so both land, next to a read of another file',async()=>{
  await writeFile(join(workspace,'notes.txt'),'alpha\nbeta\n');
  await writeFile(join(workspace,'other.txt'),'other file');
  const {service}=await make(request=>toolResults(request).length?{text:'done'}:{tools:[
   {name:'edit_file',args:{path:'notes.txt',oldText:'alpha',newText:'ALPHA'}},
   {name:'edit_file',args:{path:'notes.txt',oldText:'beta',newText:'BETA'}},
   {name:'read_file',args:{path:'other.txt'}},
  ]});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'고쳐줘',idempotencyKey:'k1'});
  expect((await service.completion(accepted.runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
  expect(await readFile(join(workspace,'notes.txt'),'utf8')).toBe('ALPHA\nBETA\n');
  const results=(await service.detail(session.id)).events.filter(event=>event.type==='tool.result');
  expect(results.map(event=>event.payload.isError)).toEqual([false,false,false]);
 });

 it('waits for several child agents at the same time, and keeps the child limit when spawns run together',async()=>{
  // agent.limits.childrenPerRun set low here (default 64), so the journal of the run stays small enough to read back whole.
  const max=8;await f.store.set(agentLimitsFile,JSON.stringify({childrenPerRun:max}));
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const extra=max+1;
  const {service}=await make((request):Turn=>{
   if(isChild(request))return {hold,text:'child finished'};
   const results=toolResults(request);
   if(!results.length)return {tools:Array.from({length:extra},(_,index)=>({name:'spawn_agent',args:{role:'task',task:'part '+index}}))};
   const ids=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
   if(!results.some(item=>item.name==='wait_agent'))return {tools:ids.map(runId=>({name:'wait_agent',args:{runId,timeoutMs:20000}}))};
   return {text:'all collected'};
  });
  expect((await service.reloadLimits()).childrenPerRun).toBe(max);
  const session=await service.createSession({});
  const live:NativeEvent[]=[];
  const unsubscribe=service.subscribe(session.id,event=>live.push(event));
  const accepted=await service.submit(session.id,{message:'나눠서 해줘',idempotencyKey:'k2'});
  // Every wait has started before any child is let go: they wait together, not one after another.
  const waits=()=>live.filter(event=>event.runId===accepted.runId&&event.type==='tool.start'&&event.payload.name==='wait_agent');
  for(let attempt=0;attempt<400&&waits().length<max;attempt++)await new Promise(resolve=>setTimeout(resolve,25));
  expect(waits()).toHaveLength(max);
  expect(live.some(event=>event.runId===accepted.runId&&event.type==='tool.result'&&event.payload.name==='wait_agent')).toBe(false);
  release();
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  unsubscribe();
  expect(result).toMatchObject({state:'succeeded',finalText:'all collected'});
  const detail=await service.detail(session.id);
  const children=detail.runs.filter(run=>run.parentRunId===accepted.runId);
  expect(children).toHaveLength(max);
  expect(children.every(run=>run.state==='succeeded')).toBe(true);
  const spawnErrors=detail.events.filter(event=>event.runId===accepted.runId&&event.type==='tool.result'&&event.payload.name==='spawn_agent'&&event.payload.isError);
  expect(spawnErrors).toHaveLength(extra-max);
 },40_000);

 it('collects several children with one wait_agent call that returns when all of them have finished',async()=>{
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {service,model}=await make((request):Turn=>{
   if(isChild(request))return {hold,text:'part done'};
   const results=toolResults(request);
   if(!results.length)return {tools:[0,1,2].map(index=>({name:'spawn_agent',args:{role:'task',task:'part '+index}}))};
   const ids=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:20000}}]};
   return {text:results.find(item=>item.name==='wait_agent')!.text.split('\n')[0]!};
  });
  const session=await service.createSession({});
  const waiting=Promise.withResolvers<void>();
  const live:NativeEvent[]=[];
  const unsubscribe=service.subscribe(session.id,event=>{
   live.push(event);
   if(event.type==='tool.start'&&event.payload.name==='wait_agent')waiting.resolve();
  });
  const accepted=await service.submit(session.id,{message:'셋으로 나눠',idempotencyKey:'k3'});
  try{
   // Observe the wait itself; the scheduler may need more than 200 ms to start it.
   await waiting.promise;
   expect(model.requests.filter(request=>!isChild(request))).toHaveLength(2);
   expect(live.some(event=>event.type==='tool.result'&&event.payload.name==='wait_agent')).toBe(false);
  }finally{unsubscribe();release();}
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'3/3 finished'});
  expect(model.requests.filter(request=>!isChild(request))).toHaveLength(3);
 });

 it('does not make the other calls of a response wait because it also updates the todo list',async()=>{
  const {service}=await make((request):Turn=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[
    {name:'todo_write',args:{todos:[{content:'둘 다 실행',status:'in_progress'}]}},
    {name:'exec',args:{command:'sleep 0.4; echo a'}},
    {name:'exec',args:{command:'sleep 0.4; echo b'}},
   ]};
   return {text:'ok'};
  });
  const session=await service.createSession({});
  const live:NativeEvent[]=[];
  const unsubscribe=service.subscribe(session.id,event=>live.push(event));
  const accepted=await service.submit(session.id,{message:'같이',idempotencyKey:'k4'});
  await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  unsubscribe();
  // Both commands started before either finished.
  const steps=live.filter(event=>(event.type==='tool.start'||event.type==='tool.result')&&event.payload.name==='exec').map(event=>event.type);
  expect(steps.slice(0,2)).toEqual(['tool.start','tool.start']);
 });
});
