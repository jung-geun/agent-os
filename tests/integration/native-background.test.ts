import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {CliTasks} from '@agent-os/contracts/cli-models';
import {backgroundText,NativeSessionBackground,NativeSessionSummary} from '@agent-os/contracts/native-agent';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {TerminalWork} from '../../apps/control/src/agent-terminals.ts';
import type {BackgroundJob,BackgroundJobs} from '../../apps/control/src/native-async.ts';
import {backgroundCounts,sessionBackground} from '../../apps/control/src/native-background.ts';
import {DetachedJobs} from '../../apps/control/src/native-detached-jobs.ts';
import {formatPaneList,paneIdOf} from '../../apps/control/src/native-panes.ts';
import {readTasks} from '../../apps/control/src/cli-task-routes.ts';
import {sessionRow} from '../../scripts/agentos-cli/session.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {scriptedModel} from './native-model.ts';

/** Work a conversation started that outlives its run (native-background.ts): attribution, the lists that show it, and the way back. */
describe('background work of a conversation',()=>{
 let f:IntegrationFixture,agent:NativeAgentService,works:TerminalWork[];
 beforeEach(async()=>{
  f=await integrationFixture();works=[];
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'끝'})).api,store:f.store,audit:async()=>{}});
  await agent.start();agent.terminalWork=async()=>works;
 },60000);
 afterEach(async()=>{await agent?.close();await f?.close();},60000);
 const run=async(sessionId:string,state:string,parent?:string)=>{
  const id=randomUUID(),now=new Date().toISOString();
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,created_at,started_at,finished_at) VALUES(${id},${sessionId},${parent??null},${parent?'task':'main'},${'p'},${createHash('sha256').update(id).digest('hex')},${state},${now},${now},${state==='running'?null:now})`;
  return id;
 };
 const child=async(parent:string,title:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;return id;};
 const terminal=(address:string,createdBy:string):TerminalWork=>({address,label:'rounds '+address,createdBy,startedAt:'2026-12-22T01:00:00.000Z',attach:'hc attach '+address});
 const listed=async(id:string,background=true)=>(await agent.listSessions('hide',{background})).items.find(item=>item.id===id)!;

 it('counts terminals for the session that made them and its conversation, sub-agents at work, and nothing of the owner',async()=>{
  const main=(await agent.createSession({title:'실험'})).id,other=(await agent.createSession({title:'다른 대화'})).id;
  const parent=await run(main,'succeeded');await run(other,'succeeded');
  const done=await child(main,'끝난 하위'),busy=await child(main,'일하는 하위');
  await run(done,'succeeded',parent);await run(busy,'running',parent);
  works=[terminal('t1',main),terminal('t2',done),terminal('t3','owner'),terminal('t4',randomUUID())];
  expect(await listed(main)).toMatchObject({lastState:'succeeded',background:{jobs:0,agents:1,terminals:2}});
  expect((await listed(done)).background).toEqual({jobs:0,agents:0,terminals:1});
  expect(await listed(other)).not.toHaveProperty('background');
  // A client that did not ask never gets the field: its strict schema from before would refuse the list.
  expect(await listed(main,false)).not.toHaveProperty('background');
  const detail=NativeSessionBackground.parse(await agent.sessionBackground(main));
  expect(detail).toMatchObject({jobs:0,agents:1,terminals:2});
  expect(detail.items.map(item=>[item.kind,item.address??item.sessionId])).toEqual([['terminal','t1'],['terminal','t2'],['agent',busy]]);
  await expect(agent.sessionBackground(randomUUID())).rejects.toMatchObject({code:'not_found'});
 });
 it('counts detached jobs with a masked label until they finish',async()=>{
  const secret=['ghp','A1b2C3d4E5'.repeat(4).slice(0,36)].join('_'),id=(await agent.createSession({})).id;
  const jobs=new DetachedJobs(()=>undefined),host={host:{changed:()=>undefined},cancel:()=>undefined} as unknown as BackgroundJobs;
  const job={id:'j1',tool:'exec',toolCallId:'c',label:'deploy '+secret,state:'running',startedAt:Date.now(),delivered:false,controller:new AbortController(),done:Promise.resolve()} as BackgroundJob;
  expect(jobs.keep(job,host,id,randomUUID(),{kind:'owner'},4,60_000)).toBe(true);
  const source={db:f.db,jobs:()=>jobs.open()};
  expect((await backgroundCounts(source)).get(id)).toEqual({jobs:1,agents:0,terminals:0});
  const [item]=(await sessionBackground(source,id)).items;expect(item!.label).toMatch(/^deploy /);expect(item!.label).not.toContain(secret);
  jobs.finish(job,text=>text,'succeeded');expect((await backgroundCounts(source)).has(id)).toBe(false);
 });
 it('returns to the last run\'s own state when everything ended, and answers when terminals cannot be read',async()=>{
  const id=(await agent.createSession({})).id;await run(id,'failed');
  works=[terminal('t1',id)];expect(await listed(id)).toMatchObject({lastState:'failed',background:{terminals:1}});
  works=[];const after=await listed(id);expect(after.lastState).toBe('failed');expect(after).not.toHaveProperty('background');
  agent.terminalWork=async()=>{throw new Error('hc');};expect((await listed(id)).lastState).toBe('failed');
 });
 it('is not an active run: draining does not see a terminal',async()=>{
  const id=(await agent.createSession({})).id;await run(id,'succeeded');works=[terminal('t1',id)];
  expect(await agent.ownedWork()).toEqual({running:0,queued:0});
  // The menu bars count it apart from running conversations, and not at all while the conversation itself works.
  expect(await agent.backgroundConversations()).toBe(1);
  await run(id,'running');expect(await agent.backgroundConversations()).toBe(0);
 });
 it('shows in pane list, the TUI task list and agentos session list',async()=>{
  const id=(await agent.createSession({title:'실험'})).id,parent=await run(id,'succeeded'),sub=await child(id,'하위');await run(sub,'succeeded',parent);
  works=[terminal('t2s',sub)];
  const panes=await agent.panes();
  expect(panes.items.find(item=>item.pane===paneIdOf(id))).toMatchObject({state:'idle',background:{terminals:1}});
  expect(formatPaneList(panes)).toMatch(/done {2}task .*백그라운드 작업 중: 터미널 1개/);
  const {items}=CliTasks.parse(await readTasks({agent},id));
  expect(items.find(item=>item.id==='terminal:t2s')).toMatchObject({kind:'job',state:'running',title:'rounds t2s',sessionId:id,sessionTitle:'실험',detail:'터미널 t2s · hc attach t2s'});
  const item=NativeSessionSummary.parse(await listed(id)),{background:_background,...plain}=item;
  expect(sessionRow(item)).toContain('background');expect(sessionRow(plain)).toContain('succeeded');expect(sessionRow({...item,lastState:'running'})).toContain('running');
  expect(backgroundText({jobs:1,agents:2,terminals:3})).toBe('터미널 3개 · 하위 에이전트 2개 · 작업 1개');
 });
});
