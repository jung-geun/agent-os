import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {currentAgentPrincipal} from '@agent-os/db';
import {claimNext,lockScheduler,registerWait,reserveCapacity} from '../../apps/control/src/scheduler.ts';
import {finishRun} from '../../apps/control/src/run-events.ts';
import {integrationFixture,seedAgent,seedRun,type IntegrationFixture} from './fixtures.ts';
import {agentServices,configuredAdmission} from './services.ts';

describe('persistent scheduler ownership and cancellation',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f?.close();},60000);

 it('admits identical run retries once and rejects a reused key with different payload',async()=>{
  const agent=await seedAgent(f),agents=await agentServices(f);await configuredAdmission(f);
  const input={prompt:'durable admission '+randomUUID(),idempotencyKey:randomUUID()};
  const results=await Promise.all(Array.from({length:6},()=>agents.submit(f.owner,agent.sessionId,input)));
  expect(new Set(results.map(result=>result.runId)).size).toBe(1);
  await expect(agents.submit(f.owner,agent.sessionId,{...input,prompt:'different payload'})).rejects.toMatchObject({code:'idempotency_conflict',status:409});
  expect(await f.db.sql`SELECT 1 FROM runs WHERE session_id=${agent.sessionId}`).toHaveLength(1);
  expect(await f.db.sql`SELECT 1 FROM messages WHERE session_id=${agent.sessionId} AND role='user'`).toHaveLength(1);
 });

 it('claims FIFO across sessions and permits only one concurrent claim per agent',async()=>{
  const agent=await seedAgent(f), secondSession=randomUUID();
  await f.db.sql`INSERT INTO sessions(id,agent_id,profile_version,harness,created_by) VALUES(${secondSession},${agent.id},1,'pi',${f.owner.id})`;
  const first=await seedRun(f,agent), second=await seedRun(f,agent,{sessionId:secondSession}), third=await seedRun(f,agent);
  const claims=await Promise.all(Array.from({length:8},()=>claimNext(f.db)));
  expect(claims.filter(Boolean).map(run=>run!.id)).toEqual([first]);
  const [owned]=await f.db.sql`SELECT active_run_id,lease_epoch FROM agents WHERE id=${agent.id}`;
  expect(owned!.active_run_id).toBe(first);
  expect(Number(owned!.lease_epoch)).toBe(1);
  const [remaining]=await f.db.sql`SELECT count(*)::int AS count FROM runs WHERE agent_id=${agent.id} AND state='queued'`;
  expect(remaining!.count).toBe(2);
  await f.db.tx(async sql=>{await lockScheduler(sql);await finishRun(sql,first,'succeeded');await sql`UPDATE agents SET active_run_id=NULL WHERE id=${agent.id}`;});
  expect((await claimNext(f.db))?.id).toBe(second);
  expect(await claimNext(f.db)).toBeNull();
  const [last]=await f.db.sql`SELECT state FROM runs WHERE id=${third}`;expect(last!.state).toBe('queued');
 });

 it('detects a cross-agent cycle through active and queued FIFO predecessors atomically',async()=>{
  const a=await seedAgent(f), b=await seedAgent(f);
  const a1=await seedRun(f,a,{state:'running'}), b1=await seedRun(f,b,{state:'running'});
  const a2=await seedRun(f,a), b2=await seedRun(f,b);
  await f.db.tx(async sql=>{await lockScheduler(sql);await reserveCapacity(sql,{id:a1,agent_id:a.id});await reserveCapacity(sql,{id:b1,agent_id:b.id});});
  await f.db.tx(sql=>registerWait(sql,a1,b2,60000));
  await expect(f.db.tx(sql=>registerWait(sql,b1,a2,60000))).rejects.toMatchObject({code:'cyclic_wait',status:409});
  const explicit=await f.db.sql`SELECT caller_run_id,target_run_id FROM wait_edges WHERE kind='explicit'`;
  expect(explicit.map(row=>[row.caller_run_id,row.target_run_id])).toEqual([[a1,b2]]);
  await expect(f.db.tx(sql=>registerWait(sql,a1,a2,60000))).rejects.toMatchObject({code:'cyclic_wait'});
  const [run]=await f.db.sql`SELECT state FROM runs WHERE id=${a2}`;expect(run!.state).toBe('queued');
 });

 it('reserves the entire queued predecessor chain or rolls back the wait and every partial reservation',async()=>{
  const a=await seedAgent(f),b=await seedAgent(f),caller=await seedRun(f,a,{state:'running'});
  const predecessor=await seedRun(f,b),target=await seedRun(f,b);
  await f.db.tx(async sql=>{await lockScheduler(sql);await reserveCapacity(sql,{id:caller,agent_id:a.id});await sql`UPDATE scheduler_limits SET max_runs=2 WHERE singleton`;});
  await expect(f.db.tx(sql=>registerWait(sql,caller,target,60000))).rejects.toMatchObject({code:'capacity_exceeded'});
  expect(await f.db.sql`SELECT 1 FROM wait_edges WHERE kind='explicit'`).toHaveLength(0);
  expect(await f.db.sql`SELECT 1 FROM queue_reservations WHERE run_id IN (${predecessor},${target}) AND state='held'`).toHaveLength(0);
  await f.db.sql`UPDATE scheduler_limits SET max_runs=3 WHERE singleton`;
  await f.db.tx(sql=>registerWait(sql,caller,target,60000));
  const held=await f.db.sql`SELECT run_id FROM queue_reservations WHERE kind='progress' AND state='held' ORDER BY run_id`;
  expect(held.map(row=>row.run_id).sort()).toEqual([predecessor,target].sort());
 });

 it('cancels a queued accepted tree but not unrelated work and cannot revive terminal runs',async()=>{
  const a=await seedAgent(f),b=await seedAgent(f),parent=await seedRun(f,a);
  const child=await seedRun(f,b,{parentId:parent,rootId:parent}),unrelated=await seedRun(f,b);
  const agents=await agentServices(f);
  expect(await agents.cancel(f.owner,parent,{cascade:true})).toEqual({state:'cancelled'});
  const rows=await f.db.sql`SELECT id,state,completed_at FROM runs ORDER BY accepted_seq`;
  expect(rows.map(row=>[row.id,row.state])).toEqual([[parent,'cancelled'],[child,'cancelled'],[unrelated,'queued']]);
  expect(rows[0]!.completed_at).not.toBeNull();expect(rows[1]!.completed_at).not.toBeNull();
  const before=await f.db.sql`SELECT seq FROM events WHERE run_id=${parent}`;
  await agents.cancel(f.owner,parent,{cascade:true});
  await f.db.tx(sql=>finishRun(sql,parent,'succeeded',{incorrect:true}));
  expect(await f.db.sql`SELECT seq FROM events WHERE run_id=${parent}`).toEqual(before);
  await expect(f.db.sql`UPDATE runs SET state='queued',completed_at=NULL WHERE id=${parent}`).rejects.toMatchObject({code:'23514'});
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${parent}`)[0]!.state).toBe('cancelled');
 });

 it('keeps uncertain active cancellation occupied, revokes execution and blocks the next run',async()=>{
  const agent=await seedAgent(f),running=await seedRun(f,agent,{state:'running'}),queued=await seedRun(f,agent);
  await f.db.tx(async sql=>{await lockScheduler(sql);await reserveCapacity(sql,{id:running,agent_id:agent.id});});
  const agents=await agentServices(f);
  // No runner credential exists: a live execution cannot be proven stopped by losing control connectivity.
  expect(await agents.cancel(f.owner,running,{cascade:false})).toEqual({state:'interrupted'});
  const [state]=await f.db.sql`SELECT a.active_run_id,a.lease_epoch,r.state,r.completed_at,s.observed_state FROM agents a JOIN runs r ON r.id=a.active_run_id JOIN sandboxes s ON s.id=a.sandbox_id WHERE a.id=${agent.id}`;
  expect(state).toMatchObject({active_run_id:running,state:'interrupted',observed_state:'reconciling'});
  expect(state!.completed_at).not.toBeNull();
  expect(Number(state!.lease_epoch)).toBeGreaterThan(1);
  await expect(currentAgentPrincipal(f.db.sql,agent.id,running,1)).rejects.toMatchObject({code:'stale_execution_epoch'});
  expect(await claimNext(f.db)).toBeNull();
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${queued}`)[0]!.state).toBe('queued');
  expect(await f.db.sql`SELECT 1 FROM queue_reservations WHERE run_id=${running} AND kind='run' AND state='held'`).toHaveLength(1);
 });

 it.each(['succeeded','failed','cancelled','interrupted'] as const)('retains %s completion and releases only run capacity once',async state=>{
  const agent=await seedAgent(f),run=await seedRun(f,agent,{state:'running'});
  await f.db.tx(async sql=>{await lockScheduler(sql);await reserveCapacity(sql,{id:run,agent_id:agent.id});await sql`UPDATE sandboxes SET desired_state='running',observed_state='running' WHERE id=${agent.sandboxId}`;await finishRun(sql,run,state,{marker:state});});
  await f.db.tx(sql=>finishRun(sql,run,state==='succeeded'?'failed':'succeeded'));
  const [row]=await f.db.sql`SELECT state,result,completed_at FROM runs WHERE id=${run}`;
  expect(row).toMatchObject({state,result:{marker:state}});expect(row!.completed_at).not.toBeNull();
  expect(await f.db.sql`SELECT 1 FROM queue_reservations WHERE run_id=${run} AND kind IN ('run','progress') AND state='held'`).toHaveLength(0);
  expect(await f.db.sql`SELECT 1 FROM queue_reservations WHERE run_id=${run} AND kind='sandbox' AND state='held'`).toHaveLength(1);
  expect(await f.db.sql`SELECT 1 FROM events WHERE run_id=${run} AND type='run.state' AND payload->>'state'=${state}`).toHaveLength(1);
 });
});
