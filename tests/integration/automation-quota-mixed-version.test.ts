import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeGenerationHooks} from '../../apps/control/src/control-generation.ts';
import {readRequester} from '../../apps/control/src/native-requester.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId as paidId,nativeSpec,scriptedModel,toolNamesOf,userTexts,type Turn} from './native-model.ts';

/*
 * A quota retry while two AgentOS versions share the database (a zero-downtime update) and after a rollback, when the older one runs
 * alone (docs/automation-quota-retry.md). v0.1.50 takes any queued run it owns, that nobody owns, or whose generation is gone, and reads
 * its recorded requester with a strict schema: a field it does not know makes the requester unknown, which in a console conversation
 * counts as the owner, on the default model. So the retry must keep that record unchanged and never be queued.
 */
/** requesterAutomation exactly as released in v0.1.50 (packages/contracts/src/native-agent.ts): keep this copy as it is. */
const released0150=z.object({kind:z.literal('automation'),id:z.string().max(100),untrusted:z.literal(true).optional()}).strict();
const planId='b8bcb57d-0730-47b4-bf4b-b88006cdf376',binding={connectionId:planId,model:nativeSpec.id},input={message:'정기 보고',idempotencyKey:'automation-quota:attempt-1'};
const gate=()=>{let open!:()=>void;const hold=new Promise<void>(resolve=>{open=resolve;});return {hold,open};};

describe('quota retry across AgentOS versions',{timeout:60_000},()=>{
 let f:IntegrationFixture,workspaceRoot:string,agents:NativeAgentService[],alive:Set<string>,active:string,gates:ReturnType<typeof gate>[];
 beforeEach(async()=>{f=await integrationFixture();workspaceRoot=join(f.config.home,'native-workspace');await mkdir(workspaceRoot,{recursive:true});agents=[];alive=new Set();active='';gates=[];},60_000);
 afterEach(async()=>{for(const item of gates)item.open();for(const agent of agents)await agent.close();await f.close();},60_000);
 const held=()=>{const item=gate();gates.push(item);return item;};
 /** One AgentOS process on the shared database; `generation` null: a plain start, as after a rollback without generations. */
 async function start(generation:string|null,decide:()=>Turn=()=>({text:'done'})){
  const fake=scriptedModel(decide),used:string[]=[],stream=fake.api.streamApproved;
  const offer=(id:string,methodId:string)=>({id,providerId:'anthropic',status:'configured',methodId,models:[{id:nativeSpec.id,name:nativeSpec.name}]});
  fake.api.connections=async()=>({items:[offer(paidId,'api-key'),offer(planId,'oauth')]});
  fake.api.automationConnectionSnapshot=async()=>[offer(planId,'oauth')];
  fake.api.streamApproved=(id,...args)=>{used.push(id);return stream(id,...args);};
  const hooks:NativeGenerationHooks|undefined=generation===null?undefined:{id:generation,draining:()=>false,isActive:()=>active===generation,activeId:async()=>active,alive:async()=>alive,forwardCancel:async()=>null,forwardSteer:async()=>null};
  if(generation!==null){alive.add(generation);active||=generation;}
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:fake.api,store:f.store,audit:async()=>{},...hooks?{generation:hooks}:{}});
  agents.push(agent);await agent.start();
  await agent.updateConfig({enabled:true,connectionId:paidId,model:nativeSpec.id,restrictToWorkspace:false});
  return {agent,used,requests:fake.requests};
 }
 const row=async(id:string)=>(await f.db.sql`SELECT state,owner_generation,error_code FROM native_runs WHERE id=${id}`)[0]!;
 /** The process takes and finishes ordinary work of another conversation (so it did look at the queue), and its model never saw the retry. */
 async function worksWithoutRetry({agent,requests}:{agent:NativeAgentService;requests:Parameters<typeof userTexts>[0][]}){
  const session=await agent.createSession({title:'other'}),{runId}=await agent.submit(session.id,{message:'다른 일',idempotencyKey:'other-'+requests.length});
  expect((await agent.completion(runId)).state).toBe('succeeded');
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.flatMap(userTexts).filter(text=>text.includes(input.message))).toEqual([]);
 }
 const recorded=async(id:string)=>(await f.db.sql`SELECT payload FROM native_events WHERE run_id=${id} AND type='run.queued'`).map(item=>(item.payload as {requester:unknown}).requester);
 /** Every state a retry was ever recorded in, seen by the database itself. */
 async function watchStates(){
  await f.db.sql`CREATE TABLE retry_states(state TEXT)`;
  await f.db.sql`CREATE TRIGGER retry_insert AFTER INSERT ON native_runs WHEN NEW.idempotency_key LIKE 'automation-quota:%' BEGIN INSERT INTO retry_states VALUES(NEW.state); END`;
  await f.db.sql`CREATE TRIGGER retry_update AFTER UPDATE OF state ON native_runs WHEN NEW.idempotency_key LIKE 'automation-quota:%' BEGIN INSERT INTO retry_states VALUES(NEW.state); END`;
  return async()=>(await f.db.sql`SELECT state FROM retry_states`).map(item=>String(item.state));
 }

 it('shows why: the released schema refuses an extra requester field, and the format is still the released one',()=>{
  const withBinding={kind:'automation',id:'a',quotaRetry:binding};
  expect(released0150.safeParse(withBinding).success).toBe(false);
  expect(readRequester(withBinding)).toBeNull();
  for(const value of [{kind:'automation',id:'a'},{kind:'automation',id:'a',untrusted:true}])expect(readRequester(value)).toEqual(released0150.parse(value));
 });
 it('two versions at once: the other one never gets the retry, which runs here on its plan and model',async()=>{
  const states=await watchStates(),model=held();
  const old=await start('gen-old-1'),next=await start('gen-new-1',()=>({hold:model.hold,text:'done'}));active='gen-new-1';
  const session=await next.agent.createSession({title:'t'}),{runId}=await next.agent.startQuotaRetry(session.id,input,'auto-1',binding);
  expect(await row(runId)).toMatchObject({state:'running',owner_generation:'gen-new-1'});
  // The other version looks for work, also as the active one again (an update taken back while both live).
  for(active of ['gen-new-1','gen-old-1']){await old.agent.resume();await worksWithoutRetry(old);}
  expect(await row(runId)).toMatchObject({state:'running',owner_generation:'gen-new-1'});
  model.open();
  expect((await next.agent.completion(runId)).state).toBe('succeeded');
  expect(new Set(next.used)).toEqual(new Set([planId]));await worksWithoutRetry(old);
  expect(await states()).toEqual(['running','succeeded']);
  const who=await recorded(runId);
  expect(who).toEqual([{kind:'automation',id:'auto-1'}]);expect(released0150.safeParse(who[0]).success).toBe(true);
 });
 it('a queued run that cannot be claimed is tried once per pass: the next one starts and the process keeps answering',async()=>{
  const {agent}=await start(null),rows=(agent as unknown as {runRows:{claim(at:unknown,id:unknown):Promise<unknown[]>}}).runRows,claim=rows.claim.bind(rows);
  const [one,two]=[await agent.createSession({title:'a'}),await agent.createSession({title:'b'})];let stuck:unknown=null,tries=0;
  // The first queued run is refused every time. The guard ends a loop that would otherwise never let this test fail.
  rows.claim=async(at,id)=>{stuck??=id;if(id!==stuck)return claim(at,id);if(++tries>50)throw new Error('the same run was tried without end');return [];};
  const first=await agent.submit(one.id,{message:'첫째',idempotencyKey:'stuck-1'});
  const second=await agent.submit(two.id,{message:'둘째',idempotencyKey:'free-1'});
  expect((await agent.completion(second.runId)).state).toBe('succeeded');
  expect(stuck).toBe(first.runId);expect((await row(first.runId)).state).toBe('queued');expect(tries).toBeLessThan(10);
 });
 it.each(['gen-old-1',null] as const)('rollback: the older version alone (%s) ends an unfinished retry and never runs it',async generation=>{
  const model=held(),next=await start(generation?'gen-new-1':null,()=>({hold:model.hold,text:'done'}));
  const session=await next.agent.createSession({title:'t'}),{runId}=await next.agent.startQuotaRetry(session.id,input,'auto-1',binding);
  await expect.poll(()=>next.used.length).toBe(1);
  alive.delete('gen-new-1');active=generation??''; // the newer process is gone without a word
  const old=await start(generation);await old.agent.resume();await worksWithoutRetry(old);
  expect(await row(runId)).toMatchObject({state:'interrupted',error_code:'restart_interrupted'});
  expect((await f.db.sql`SELECT id FROM native_runs WHERE state='queued'`)).toHaveLength(0);
 });
 it('an update that stops a working retry does not record it to be continued without its binding',async()=>{
  const model=held(),next=await start(null,()=>({hold:model.hold,text:'done'}));
  const session=await next.agent.createSession({title:'t'}),{runId}=await next.agent.startQuotaRetry(session.id,input,'auto-1',binding);
  await expect.poll(()=>next.used.length).toBe(1);
  expect(await next.agent.drainForRestart({upgradeId:'up-1',kind:'release'},{graceMs:0,settleMs:5_000})).toMatchObject({suspended:0,queued:0});
  expect(await row(runId)).toMatchObject({state:'interrupted',error_code:'restart_interrupted'});
  await next.agent.close();agents.splice(0);
  const old=await start(null);await old.agent.resumeAfterRestart('rolled_back');await worksWithoutRetry(old);
  expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id}`).toHaveLength(1);
 });
 it('starts only in an idle conversation, also when the other version has the work there, and records nothing otherwise',async()=>{
  const model=held(),old=await start('gen-old-1',()=>({hold:model.hold,text:'done'})),next=await start('gen-new-1');
  const session=await next.agent.createSession({title:'t'}),busy=await old.agent.submit(session.id,{message:'먼저 온 일',idempotencyKey:'first'});
  await expect.poll(async()=>(await row(busy.runId)).state).toBe('running');
  await expect(next.agent.startQuotaRetry(session.id,input,'auto-1',binding)).rejects.toMatchObject({code:'conflict'});
  expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id}`).toHaveLength(1);
  model.open();await old.agent.completion(busy.runId);
  const attempts=await Promise.allSettled([next.agent.startQuotaRetry(session.id,input,'auto-1',binding),old.agent.startQuotaRetry(session.id,input,'auto-1',binding)]);
  expect(attempts.map(item=>item.status).sort()).toEqual(['fulfilled','rejected']);
  for(const item of attempts)if(item.status==='fulfilled')await next.agent.completion(item.value.runId);
  await expect(next.agent.startQuotaRetry(session.id,input,'auto-1',binding)).rejects.toMatchObject({code:'conflict'});
 });
 it('works as the automation (never the owner) and gets no tool that puts other models to work',async()=>{
  const next=await start(null),session=await next.agent.createSession({title:'t'}),roles=new Set<string>(),role=next.agent.runRole.bind(next.agent);
  next.agent.runRole=run=>{const value=role(run);roles.add(value);return value;};
  const plain=await next.agent.submit(session.id,{message:'정기 보고',idempotencyKey:'automation:plain'},{kind:'automation',id:'auto-1'});await next.agent.completion(plain.runId);await next.agent.whenIdle();
  const usual=toolNamesOf(next.requests[0]!),before=next.requests.length;
  next.used.length=0;
  const {runId}=await next.agent.startQuotaRetry(session.id,input,'auto-1',binding);await next.agent.completion(runId);await next.agent.whenIdle();
  const tools=toolNamesOf(next.requests[before]!);
  expect(usual).toContain('spawn_agent');expect(tools).toContain('exec');
  for(const name of ['spawn_agent','resume_agent','project','image_generate','tts','sessions_send','automation_save','task_graph','neon_plan'])expect(tools).not.toContain(name);
  expect([...roles]).toEqual(['system']);expect(new Set(next.used)).toEqual(new Set([planId]));
 });
});
