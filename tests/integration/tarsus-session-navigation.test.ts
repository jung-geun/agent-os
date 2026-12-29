import {listPipeline} from '../../apps/control/src/native-task-pipeline.ts';
import {createHash,randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {sessionNavigation,writableNavigationSession} from '../../apps/control/src/native-session-navigation.ts';
import {openClawRunTools} from '../../apps/control/src/native-tools-openclaw/run-tools.ts';
import {toolRulesFor} from '../../apps/control/src/native-tools-openclaw/policy.ts';
import {navigationBlockedBy,newTaintTracker,taintSourceOf} from '../../apps/control/src/native-safety.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

describe('tarsus session navigation (backend)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f.close();});
 const session=async(title:string,parent:string|null=null)=>{
  const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;return id;
 };
 const run=async(id:string,{parent=null,prompt='literal request',answer='visible answer',requester={kind:'owner'},typed=false}:{parent?:string|null;prompt?:string;answer?:string;requester?:NativeRequester|null;typed?:boolean}={})=>{
  const runId=randomUUID(),hash=createHash('sha256').update(prompt).digest('hex');
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,final_text,error_message)
   VALUES(${runId},${id},${parent},${parent?'task':'main'},${prompt},${hash},'succeeded',${answer},'private provider error')`;
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${id},${runId},'run.queued',${JSON.stringify({requester,typed})}),(${id},${runId},'tool.result',${JSON.stringify({output:'raw result must not escape'})})`;
  return runId;
 };
 const tools=()=>{
  const navigation=sessionNavigation(f.db),submit=vi.fn(),steer=vi.fn();
  const list=vi.fn(navigation.list),get=vi.fn(navigation.get),turns=vi.fn((_id:string,limit:number,item:NonNullable<Awaited<ReturnType<typeof navigation.get>>>)=>navigation.turns(item,limit));
  const tasks=vi.fn((input:unknown)=>listPipeline(f.db,input,true));
  const deps={store:f.store,rules:toolRulesFor(f.store),workspaceRoot:f.config.home,sessions:{tasks,list,get,turns,submit,steer,create:vi.fn(),completion:vi.fn()}};
  const context:NativeRunContext={runId:randomUUID(),sessionId:randomUUID(),role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{}};
  const call=(name:string,args:object,patch:Partial<NativeRunContext>={})=>openClawRunTools(deps,{...context,...patch}).find(tool=>tool.name===name)!.execute('test',args);
  return {call,submit,steer,list,get,turns,tasks};
 };
 it('discovers nested children with parent ids, returns bounded redacted visible text, and disallows child writes',async()=>{
  const scope=await session('Owner project'),root=await run(scope,{typed:true}),child=await session('child',scope);
  const worker=await run(child,{parent:root,requester:null,prompt:'internal worker instruction'}),nested=await session('grandchild',child);
  const handle='\u27ea'+'secret:example:59'+'\u27eb',key='sk-'+'X'.repeat(30);
  await run(nested,{parent:worker,requester:null,prompt:'private context',answer:'visible answer '+handle+' '+key+' '+'z'.repeat(4000)});
  const {call,submit,steer}=tools();
  expect(JSON.stringify(await call('sessions_list',{}))).toContain(scope);
  expect(JSON.stringify(await call('sessions_list',{}))).not.toContain(child);
  expect((await call('sessions_list',{parentSessionId:scope})).details).toMatchObject({items:[{sessionId:child,parentSessionId:scope}]});
  expect((await call('sessions_list',{parentSessionId:child})).details).toMatchObject({items:[{sessionId:nested,parentSessionId:child}]});
  expect(JSON.stringify(await call('sessions_history',{sessionId:scope}))).toContain('literal request');
  const result=JSON.stringify(await call('sessions_history',{sessionId:nested,limit:1}));
  expect(result).toContain('visible answer');
  for(const marker of [key,handle,'private context','raw result','private provider error','z'.repeat(3001)])expect(result).not.toContain(marker);
  await expect(call('sessions_send',{sessionId:nested,message:'handoff'})).rejects.toThrow(/read-only.*parent/);
  expect(submit).not.toHaveBeenCalled();expect(steer).not.toHaveBeenCalled();
 });
 it('excludes private and externally requested trees even by guessed id; rejects relayed, tainted and non-owner callers',async()=>{
  const own=await session('ordinary'),secret=await session('private'),guest=await session('guest console'),external=await session('MCP console');
  const child=await session('private child',secret);
  await f.db.sql`INSERT INTO project_private_contexts(session_id) VALUES(${secret})`;
  await run(guest,{requester:{kind:'discord',userId:'guest',manager:false,guest:true}});
  await run(external,{requester:{kind:'automation',id:'fixture-external'}});
  const {call,submit,steer}=tools(),list=JSON.stringify(await call('sessions_list',{}));
  expect(list).toContain(own);
  for(const id of [secret,child,guest,external,randomUUID()]){
   expect(list).not.toContain(id);
   expect(await writableNavigationSession(f.db.sql,id)).toBe(false);
   await expect(call('sessions_history',{sessionId:id})).rejects.toThrow(/웹 콘솔 대화만/);
  }
  const relayed:NativeRequester={kind:'orchestrator',sessionId:own,runId:randomUUID(),on:{kind:'owner'}};
  await expect(call('sessions_list',{}, {runRole:()=> 'owner',authority:()=>({requester:relayed,taintedBy:undefined})})).rejects.toThrow(/소유자 본인/);
  await expect(call('sessions_list',{}, {runRole:()=> 'manager'})).rejects.toThrow(/소유자 본인/);
  await expect(call('sessions_send',{sessionId:own,message:'no'},{transferBlocked:()=>true})).rejects.toThrow(/tainted or relayed/);
  expect(submit).not.toHaveBeenCalled();expect(steer).not.toHaveBeenCalled();
 });
 it('tarsus-navigation: task reads check live owner permission and taint before and after querying',async()=>{
  const id=await session('Pipeline root');await run(id,{typed:true,prompt:'A searchable owner request'});
  const {call,tasks}=tools();
  for(const role of ['member','guest','manager'] as const)await expect(call('tasks_list',{status:'all'},{runRole:()=>role})).rejects.toThrow(/소유자 본인/);
  await expect(call('tasks_list',{}, {navigationBlocked:()=>true})).rejects.toThrow(/tainted or relayed/);
  expect(tasks).not.toHaveBeenCalled();
  const output=JSON.stringify(await call('tasks_list',{status:'all',q:'searchable'}));
  expect(output).toContain(id);expect(output).not.toContain('private provider error');
  let relayed=false;
  tasks.mockImplementationOnce(async()=>{relayed=true;return {items:[],nextOffset:null};});
  await expect(call('tasks_list',{}, {wasSessionTransfer:async()=>relayed})).rejects.toThrow(/tainted or relayed/);
  await expect(call('tasks_list',{limit:100})).rejects.toThrow();
 });
 it('tarsus-navigation: rejects tainted and transferred reads before and after fetching',async()=>{
  const own=await session('private-to-other-runs');await run(own);
  const {call,list,get,turns}=tools();
  for(const patch of [{transferBlocked:()=>true},{wasSessionTransfer:async()=>true}]){
   await expect(call('sessions_list',{},patch)).rejects.toThrow(/tainted or relayed/);
   await expect(call('sessions_history',{sessionId:own},patch)).rejects.toThrow(/tainted or relayed/);
  }
  expect(list).not.toHaveBeenCalled();expect(get).not.toHaveBeenCalled();expect(turns).not.toHaveBeenCalled();
  let blocked=false,relayed=false;
  list.mockImplementationOnce(async()=>{blocked=true;return [];});
  await expect(call('sessions_list',{},{transferBlocked:()=>blocked})).rejects.toThrow(/tainted or relayed/);
  turns.mockImplementationOnce(async()=>{relayed=true;return [];});
  await expect(call('sessions_history',{sessionId:own},{wasSessionTransfer:async()=>relayed})).rejects.toThrow(/tainted or relayed/);
  expect(list).toHaveBeenCalledOnce();expect(turns).toHaveBeenCalledOnce();
 });
 it('tarsus-navigation: tells another conversation\'s text from outside content, and marks the receiving run instead',async()=>{
  const seen=(...calls:[string,unknown?][])=>{const taint=newTaintTracker();for(const [tool,args] of calls)taint.record(taintSourceOf(tool,args),'c',args);return taint;};
  // Sending reports only where it went; reading a conversation (or waiting for its answer) taints every other check, not the next hand-over.
  expect(seen(['sessions_list'],['sessions_send',{message:'x'}]).tainted).toBe(false);
  for(const taint of [seen(['sessions_history',{}]),seen(['sessions_send',{wait:true}]),seen(['sessions_send'])]){
   expect(taint.tainted).toBe(true);expect(navigationBlockedBy(taint)).toBe(false);
   expect(taint.checkRisky('exec','exec',{},'owner','outside-workspace')).toHaveProperty('confirm');
  }
  // Outside content, a received hand-over or a secret blocks, whatever else was read before or after.
  for(const calls of [[['web_fetch',{}]],[['sessions_history',{}],['web_fetch',{}]],[['mcp__x__y',{}],['sessions_history',{}]],[['read_file',{path:'/home/me/.ssh/id_rsa'}]]] as [string,unknown?][][])expect(navigationBlockedBy(seen(...calls))).toBe(true);
  const received=newTaintTracker();received.record('session_handoff','handoff');
  expect(received.tainted).toBe(true);expect(navigationBlockedBy(received)).toBe(true);
  expect(navigationBlockedBy(undefined)).toBe(false);
 });
 it('tarsus-navigation: reads and then hands on more than once in one run, unless outside content came in',async()=>{
  const own=await session('first'),second=await session('second');await run(own,{typed:true});
  const {call,submit}=tools(),taint=newTaintTracker();
  submit.mockResolvedValue({runId:randomUUID(),state:'queued',position:0});
  await f.store.set('agent-message-targets.json',JSON.stringify({confirm:false}));
  const live={transferBlocked:()=>taint.tainted||taint.readSecret,navigationBlocked:()=>navigationBlockedBy(taint)};
  const step=async(name:string,args:object)=>{const result=await call(name,args,live);taint.record(taintSourceOf(name,args),'c',args);return result;};
  await step('sessions_history',{sessionId:own});await step('sessions_list',{});
  await step('sessions_send',{sessionId:own,message:'one'});await step('sessions_send',{sessionId:second,message:'two'});
  expect(submit).toHaveBeenCalledTimes(2);
  // The words go on as another agent's, never as the owner's own.
  for(const args of submit.mock.calls){expect(args[1].message).toMatch(/^\(다른 대화의 에이전트가 보낸 메시지\)/);expect(args[2]).toMatchObject({kind:'orchestrator',on:{kind:'owner'}});}
  taint.record('web_fetch','w');
  await expect(step('sessions_send',{sessionId:own,message:'three'})).rejects.toThrow(/tainted or relayed/);
  await expect(step('sessions_history',{sessionId:own})).rejects.toThrow(/tainted or relayed/);
  expect(submit).toHaveBeenCalledTimes(2);
 });
});
