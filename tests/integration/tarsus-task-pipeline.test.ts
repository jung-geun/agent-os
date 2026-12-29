import {TodoCommand} from '@agent-os/contracts/native-agent';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {archivePipelineFacts,listPipeline} from '../../apps/control/src/native-task-pipeline.ts';
import {mutateLedger,readLedger} from '../../apps/control/src/native-work-ledger.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

let f:IntegrationFixture;
beforeEach(async()=>{f=await integrationFixture();},60_000);
afterEach(async()=>{await f?.close();},60_000);
async function session(title:string,parent:string|null=null){
 const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;return id;
}
async function run(sessionId:string,prompt:string,state='succeeded',parent:string|null=null,error:string|null=null){
 const id=randomUUID();
 await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,error_code)
 VALUES(${id},${sessionId},${parent},${parent?'task':'main'},${prompt},${'0'.repeat(64)},${state},${error})`;
 return {id,sessionId};
}
async function event(run:{id:string;sessionId:string},type:string,payload:object){
 await f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload) VALUES(${run.id},${run.sessionId},${type},${JSON.stringify(payload)})`;
}
const write=(r:{id:string;sessionId:string},todos:Parameters<typeof import('@agent-os/contracts/native-agent').NativeTodo.parse>[0][])=>f.db.tx(sql=>mutateLedger(sql,r,TodoCommand.parse({todos})));
const owner={typed:true,requester:{kind:'owner'}};
const all=()=>listPipeline(f.db,{status:'all'});
describe('durable owner pipeline',()=>{
 it('retains done and removed todos, preserves origin across updates, and excludes rewound changes',async()=>{
  const id=await session('Release notes'),first=await run(id,'Ship release');await event(first,'run.queued',owner);
  await write(first,[{content:'Build app',status:'completed'},{content:'Review docs',status:'pending',nextStep:'Ask reviewer'},{content:'Old plan',status:'pending'}]);
  const initial=(await listPipeline(f.db,{q:'review docs'})).items[0]!;
  const second=await run(id,'Finish release');await event(second,'run.queued',owner);
  await write(second,[{content:'Review docs',status:'completed'}]);
  const old=(await readLedger(f.db,id)).todos.find(todo=>todo.content==='Old plan')!;
  await f.db.tx(sql=>mutateLedger(sql,second,{action:'defer',id:old.id,reason:'Later'}));
  expect((await listPipeline(f.db,{status:'deferred'})).items).toMatchObject([{ledgerId:old.id,reason:'Later',canContinue:true}]);
  await f.db.tx(sql=>mutateLedger(sql,second,{action:'remove',id:old.id,category:'obsolete',reason:'Replaced by simpler plan'},{canRemove:true}));
  expect((await all()).items).toEqual(expect.arrayContaining([
   expect.objectContaining({title:'Build app',status:'done'}),
   expect.objectContaining({id:initial.id,title:'Review docs',status:'done',originRunId:first.id}),
   expect.objectContaining({title:'Old plan',status:'removed',reason:'obsolete Replaced by simpler plan'}),
  ]));
  expect((await listPipeline(f.db,{q:'simpler',status:'removed',limit:1})).items).toHaveLength(1);
  await f.db.sql`UPDATE native_runs SET rewound_at=${new Date().toISOString()} WHERE id=${second.id}`;
  expect((await listPipeline(f.db,{q:'review'})).items[0]).toMatchObject({id:initial.id,status:'planned',nextStep:'Ask reviewer'});
  expect((await listPipeline(f.db,{status:'removed'})).items).toEqual([]);
  expect((await readLedger(f.db,id)).todos).toHaveLength(3);
 });
 it('shows owner and child waits only while there is an outstanding question or work',async()=>{
  const id=await session('Waits'),first=await run(id,'Check approvals');await event(first,'run.queued',owner);
  const child=await session('Waiting child',id),worker=await run(child,'Perform check','running',first.id),askId=randomUUID();
  await write(first,[{content:'Await approval',status:'pending',waitingOn:'owner'},{content:'Await check',status:'pending',waitingOn:'work'}]);
  await event(first,'run.question',{askId,state:'asked'});
  expect((await listPipeline(f.db,{status:'waiting_on_owner',q:'await approval'})).items).toMatchObject([{canContinue:false}]);
  expect((await listPipeline(f.db,{status:'waiting_on_work',q:'await check'})).items).toMatchObject([{canContinue:false}]);
  await event(first,'run.question',{askId,state:'answered'});
  await f.db.sql`UPDATE native_runs SET state='succeeded' WHERE id=${worker.id}`;
  expect((await listPipeline(f.db,{status:'blocked',q:'await'})).items).toMatchObject([{canContinue:true},{canContinue:true}]);
 });
 it('keeps a timed-out child resumable, and uses its latest run when it finishes',async()=>{
  const root=await session('Parent'),first=await run(root,'Owner work');await event(first,'run.queued',owner);
  const id=await session('Worker',root),expired=await run(id,'private instruction','failed',first.id,'timeout');
  await event(expired,'run.worktree',{branch:'worker/branch'});
  expect((await listPipeline(f.db,{status:'interrupted'})).items).toMatchObject([{kind:'child',title:'Worker',rootSessionId:root,sessionId:id,canContinue:true,runId:expired.id,branch:'worker/branch'}]);
  const done=await run(id,'continuation','succeeded',first.id);
  expect((await listPipeline(f.db,{status:'done',q:'worker'})).items).toMatchObject([{kind:'child',status:'done',runId:done.id,originRunId:expired.id,canContinue:false}]);
 });
 it('keeps the selected request across resume and journal retention, without revealing excluded trees',async()=>{
  const id=await session('Own session'),first=await run(id,'Searchable request','cancelled');await event(first,'run.queued',owner);
  const resumed=await run(id,'Continuation message','running');await event(resumed,'run.queued',{requester:{kind:'owner'},resumedFrom:first.id});
  const hidden=await session('Foreign session'),foreign=await run(hidden,'do not expose');await event(foreign,'run.queued',{requester:{kind:'automation'}});
  await write(foreign,[{content:'Secret foreign title',status:'pending'}]);
  const privateId=await session('Private project'),privateRun=await run(privateId,'private title');await event(privateRun,'run.queued',owner);
  await f.db.sql`INSERT INTO project_private_contexts(session_id) VALUES(${privateId})`;
  await f.db.tx(async sql=>{await archivePipelineFacts(sql,'2100-01-01T00:00:00.000Z');await sql`DELETE FROM native_events`;});
  expect((await listPipeline(f.db,{q:'searchable',limit:1},true)).items).toMatchObject([{id:'request:'+first.id,runId:resumed.id,status:'in_progress'}]);
  const visible=JSON.stringify(await listPipeline(f.db,{status:'all'},true));
  expect(visible).not.toMatch(/Foreign session|Secret foreign title|Private project|private title|Continuation message/);
 });
});
