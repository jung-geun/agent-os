import Fastify from 'fastify';
import {randomBytes,randomUUID} from 'node:crypto';
import {mkdir,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {libraryVolumeName,workVolumeName} from '@agent-os/runtime';
import {AgentRoutineService,registerAgentRoutineRoutes} from '../../apps/control/src/agent-routines.ts';
import {AgentPrincipalService} from '../../apps/control/src/agent-principal.ts';
import {createAuth} from '../../apps/control/src/auth.ts';
import {LibraryService,type LibraryVolumes} from '../../apps/control/src/library.ts';
import {ModelConnectionService} from '../../apps/control/src/model-connections.ts';
import {setStandaloneControlCapabilities} from '../../apps/control/src/standalone-control.ts';
import {agentServices} from './services.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

// Real SQLite migration, grants, library, orchestration, scheduler and history. Volume writes are in memory;
// provider metadata is synthetic. No Docker, guest, network model call or production state is used.
const spec={id:'fixture-routine-model',name:'Synthetic routine model',api:'openai-responses',provider:'openai',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
describe('owner-managed persistent interval routines',()=>{
 let f:IntegrationFixture,models:ModelConnectionService;
 const services:AgentRoutineService[]=[];
 beforeEach(async()=>{f=await integrationFixture();models=new ModelConnectionService(join(f.root,'central-providers'));vi.useFakeTimers({toFake:['setInterval','clearInterval']});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();vi.useRealTimers();await models?.close();await f?.close();},60000);
 async function setup(vm=false){
  const connectionId=randomUUID(),directory=join(f.root,'central-providers',connectionId);
  await mkdir(directory,{recursive:true,mode:0o700});
  await writeFile(join(directory,'connection.json'),JSON.stringify({id:connectionId,providerId:'openai',label:'Synthetic routine provider',methodId:'fixture-protocol',status:'configured',verification:'unverified',createdAt:new Date().toISOString(),environment:{OPENAI_API_KEY:'SYNTHETIC-ROUTINE-NOT-A-CREDENTIAL'},profiles:[],config:{},models:[{...spec,baseUrl:'https://fixture.invalid/v1'}]}),{mode:0o600});
  const hook={afterSnapshot:undefined as (()=>Promise<void>)|undefined};
  const volumes:LibraryVolumes={async ensure(id){return {workVolume:workVolumeName(id),libraryVolume:libraryVolumeName(id)};},async appendSnapshot(_id,snapshot){await hook.afterSnapshot?.();return '/sandbox/library/profiles/'+snapshot.profileHash;}};
  const library=new LibraryService(f.db,f.config,volumes,models),agents=await agentServices(f);agents.dependencies.library=library;agents.dependencies.models=models;
  await library.seedDefaults(f.owner);
  const worker=await library.publish(f.owner,{kind:'agent_template',name:'routine-worker',expectedHash:null,content:'Synthetic reviewed routine instructions.',manifest:{harness:'pi',description:'Routine fixture',authMode:'connection',provider:'openai',model:spec.id,modelConnectionId:connectionId,permissions:['knowledge:read','sandbox:exec','vm:use'],delegablePermissions:['knowledge:read'],limits:{maxTurns:5,maxTokens:5000,timeoutMs:600000}}});
  const sourceId=randomUUID();await setStandaloneControlCapabilities(f.store,{id:sourceId,label:'Existing Hermes connection',capabilities:['agent:spawn',...vm?['vm:use' as const]:[]]});
  await f.db.sql`INSERT INTO settings(key,value) VALUES('admission',${f.db.sql.json({accepting:true})}) ON CONFLICT(key) DO UPDATE SET value=excluded.value`;
  await f.db.sql`UPDATE scheduler_limits SET max_runs=8,max_sandboxes=8 WHERE singleton`;
  const clock={value:Date.now()},make=()=>{const service=new AgentRoutineService(f.db,f.store,agents.orchestration,{models,now:()=>clock.value});services.push(service);return service;};
  const service=make();await service.recover();await service.resume();
  const input={name:'Reviewed hourly task',source_connection_id:sourceId,template_id:worker.id,template_hash:worker.hash,task:'Read approved knowledge only.',interval_seconds:300,reviewed:true};
  return {service,make,clock,input,agents,library,worker,sourceId,connectionId,hook};
 }
 it('spawns one pinned Pi child through main, coalesces missed intervals and skips overlapping runs',async()=>{
  const {service,clock,input,agents,sourceId}=await setup(),routine=await service.create(f.owner,input);
  await service.tick();expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);
  clock.value+=600_000;await Promise.all([service.tick(),service.tick()]);
  const [first]=await f.db.sql`SELECT * FROM agent_routine_occurrences WHERE routine_id=${routine.id}`;
  expect(first).toMatchObject({state:'spawned',scheduled_at:clock.value});
  const [run]=await f.db.sql`SELECT state,principal_id,input FROM runs WHERE id=${first!.run_id}`;
  expect(run).toMatchObject({state:'queued',principal_id:'main:external:'+sourceId,input:{prompt:'[루틴: Reviewed hourly task]\nRead approved knowledge only.'}});
  const [permissions]=await f.db.sql`SELECT permissions FROM agent_access WHERE agent_id=${first!.agent_id}`;
  expect(permissions!.permissions).toEqual(['knowledge:read','sandbox:exec']);
  clock.value+=300_000;await service.tick();expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences`).toHaveLength(1);
  expect((await service.list(f.owner)).items[0]!.active).toMatchObject({run_id:first!.run_id,run_state:'queued'});
  await agents.cancel(f.owner,String(first!.run_id));clock.value+=300_000;await service.tick();
  expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences`).toHaveLength(2);
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(2);
 },30000);
 it('allows computer permission only when both source and pinned template permit it',async()=>{
  const {service,clock,input,library,worker,sourceId}=await setup(true);
  expect((await service.review(f.owner,sourceId,worker.id,worker.hash)).effective_permissions).toEqual(['knowledge:read','sandbox:exec','vm:use']);
  await service.create(f.owner,input);clock.value+=300_000;await service.tick();
  const [first]=await f.db.sql`SELECT agent_id FROM agent_routine_occurrences`;
  expect((await f.db.sql`SELECT permissions FROM agent_access WHERE agent_id=${first!.agent_id}`)[0]!.permissions).toContain('vm:use');
  const newer=await library.publish(f.owner,{id:worker.id,kind:'agent_template',name:'routine-worker',expectedHash:worker.hash,content:'New version without computer access.',manifest:{harness:'pi',description:'Changed fixture',authMode:'connection',provider:'openai',model:spec.id,modelConnectionId:(await service.catalog(f.owner)).connections[0]!.id,permissions:['knowledge:read']}});
  await service.create(f.owner,{...input,name:'No computer',template_hash:newer.hash});clock.value+=300_000;await service.tick();
  const [second]=await f.db.sql`SELECT agent_id FROM agent_routine_occurrences ORDER BY scheduled_at DESC LIMIT 1`;
  expect((await service.review(f.owner,sourceId,worker.id,newer.hash)).effective_permissions).toEqual(['knowledge:read']);
  expect((await f.db.sql`SELECT permissions FROM agent_access WHERE agent_id=${second!.agent_id}`)[0]!.permissions).not.toContain('vm:use');
  expect((await service.list(f.owner)).items.find(row=>row.name===input.name)!.template_hash).toBe(worker.hash);
 },30000);
 it('recovers a committed spawn receipt after restart even when its source grant disappeared',async()=>{
  const {service,clock,input,make,sourceId}=await setup(),routine=await service.create(f.owner,input);clock.value+=300_000;await service.tick();await service.close();
  const [first]=await f.db.sql`SELECT * FROM agent_routine_occurrences`;
  // Simulate process loss after main's atomic commit but before attaching its returned receipt.
  await f.db.sql`UPDATE agent_routine_occurrences SET state='pending',run_id=NULL,agent_id=NULL WHERE id=${first!.id}`;
  await setStandaloneControlCapabilities(f.store,{id:sourceId,label:'Existing Hermes connection',capabilities:['resources:read']});
  const restarted=make();await restarted.recover();await restarted.resume();clock.value+=600_000;await restarted.tick();
  expect(await f.db.sql`SELECT run_id,state FROM agent_routine_occurrences`).toEqual([{run_id:first!.run_id,state:'spawned'}]);
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(1);
  expect((await restarted.list(f.owner)).items[0]).toMatchObject({id:routine.id,state:'blocked',source_available:false,active:{run_id:first!.run_id}});
 },30000);
 it('fails an uncommitted crash occurrence once and waits until the next interval',async()=>{
  const {service,clock,input,make,sourceId}=await setup(),routine=await service.create(f.owner,input);await service.close();
  const request={action:'spawn',template_id:input.template_id,template_hash:input.template_hash,task:input.task,idempotency_key:'routine:'+routine.id+':'+routine.next_due_at};
  await f.db.sql`INSERT INTO agent_routine_occurrences(id,routine_id,routine_revision,scheduled_at,attempted_at,source_connection_id,request,state) VALUES(${randomUUID()},${routine.id},1,${routine.next_due_at},${routine.next_due_at},${sourceId},${f.db.sql.json(request)},'pending')`;
  await f.db.sql`UPDATE agent_routines SET next_due_at=next_due_at+300000 WHERE id=${routine.id}`;
  clock.value+=300_000;const restarted=make();await restarted.recover();await restarted.resume();await restarted.tick();
  expect(await f.db.sql`SELECT state,error_code FROM agent_routine_occurrences`).toEqual([{state:'failed',error_code:'routine_restart_interrupted'}]);expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);
  clock.value+=300_000;await restarted.tick();expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(1);
 },30000);
 it('keeps malformed recovery rows fenced without preventing other occurrences or startup from settling',async()=>{
  const {service,input,agents,sourceId}=await setup(),bad=await service.create(f.owner,{...input,name:'Malformed occurrence'}),good=await service.create(f.owner,{...input,name:'Uncommitted occurrence'});
  await service.close();
  for(const [routine,invalid] of [[bad,true],[good,false]] as const){
   const request={action:'spawn',template_id:input.template_id,template_hash:input.template_hash,task:input.task,idempotency_key:invalid?'wrong-occurrence':'routine:'+routine.id+':'+routine.next_due_at};
   await f.db.sql`INSERT INTO agent_routine_occurrences(id,routine_id,routine_revision,scheduled_at,attempted_at,source_connection_id,request,state) VALUES(${randomUUID()},${routine.id},1,${routine.next_due_at},${routine.next_due_at},${sourceId},${f.db.sql.json(request)},'pending')`;
  }
  const errors:unknown[]=[],restarted=new AgentRoutineService(f.db,f.store,agents.orchestration,{models,onError:error=>errors.push(error)});services.push(restarted);
  await expect(restarted.recover()).resolves.toBeUndefined();
  expect(errors).toMatchObject([{code:'routine_receipt_invalid'}]);
  expect((await f.db.sql`SELECT state FROM agent_routine_occurrences WHERE routine_id=${bad.id}`)[0]!.state).toBe('pending');
  expect((await f.db.sql`SELECT state,error_code FROM agent_routine_occurrences WHERE routine_id=${good.id}`)[0]).toEqual({state:'failed',error_code:'routine_restart_interrupted'});
  await f.store.set('standalone-control.json','invalid synthetic record');
  await expect(restarted.recover()).resolves.toBeUndefined();
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);
 },30000);
 it('joins a rejected in-flight tick without turning pause or shutdown into a failure',async()=>{
  const {service,input}=await setup();await service.create(f.owner,input);
  const get=f.store.get.bind(f.store),entered=Promise.withResolvers<void>(),gate=Promise.withResolvers<void>();
  // Hold the source read so pause joins a tick that later fails with the expected admission error.
  f.store.get=async name=>{if(name==='standalone-control.json'){entered.resolve();await gate.promise;throw new AppError('service_unavailable','New work admission is paused',503,true);}return get(name);};
  try{
   const tick=service.tick(),failed=expect(tick).rejects.toMatchObject({code:'service_unavailable'});
   await entered.promise;const paused=service.pause();gate.resolve();await failed;
   await expect(paused).resolves.toBeUndefined();await expect(service.close()).resolves.toBeUndefined();
   expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);
  }finally{f.store.get=get;gate.resolve();}
 },30000);
 it('pauses and deletes future work without cancelling an accepted child or losing its history',async()=>{
  const {service,clock,input}=await setup(),routine=await service.create(f.owner,input);clock.value+=300_000;await service.tick();
  const [first]=await f.db.sql`SELECT run_id FROM agent_routine_occurrences`;
  await service.action(f.owner,routine.id,'pause',{expected_revision:1});clock.value+=600_000;await service.tick();
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${first!.run_id}`)[0]!.state).toBe('queued');
  await expect(service.action(f.owner,routine.id,'resume',{expected_revision:1})).rejects.toMatchObject({code:'revision_conflict'});
  await service.action(f.owner,routine.id,'delete',{expected_revision:2});expect((await service.list(f.owner)).items).toHaveLength(0);
  expect(await f.db.sql`SELECT state FROM runs WHERE id=${first!.run_id}`).toEqual([{state:'queued'}]);expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences`).toHaveLength(1);
  expect((await service.history(f.owner,routine.id)).items).toHaveLength(1);
 },30000);
 it('uses current source authority at commit, leaving denied spawns visible without creating runs',async()=>{
  const {service,clock,input,sourceId,hook}=await setup();await service.create(f.owner,input);
  let revoked=false;hook.afterSnapshot=async()=>{if(revoked)return;revoked=true;await setStandaloneControlCapabilities(f.store,{id:sourceId,label:'Existing Hermes connection',capabilities:['resources:read']});};
  clock.value+=300_000;await service.tick();
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);expect(await f.db.sql`SELECT state,error_code FROM agent_routine_occurrences`).toEqual([{state:'failed',error_code:'routine_source_unavailable'}]);
  expect((await service.list(f.owner)).items[0]!.state).toBe('blocked');
 },30000);
 it('fences queued preparation when the owner pauses the routine before spawn commit',async()=>{
  const {service,clock,input,hook}=await setup(),routine=await service.create(f.owner,input);
  let paused=false;hook.afterSnapshot=async()=>{if(paused)return;paused=true;await service.action(f.owner,routine.id,'pause',{expected_revision:1});};
  clock.value+=300_000;await service.tick();expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(0);
  expect(await f.db.sql`SELECT state,error_code FROM agent_routine_occurrences`).toEqual([{state:'failed',error_code:'routine_paused'}]);
 },30000);
 it('honors admission and capacity fences, records a failed spawn once, and never retries in the same interval',async()=>{
  const {service,clock,input,agents,sourceId}=await setup();await service.create(f.owner,input);clock.value+=300_000;
  await f.db.sql`UPDATE settings SET value=${f.db.sql.json({accepting:false})} WHERE key='admission'`;
  await expect(service.tick()).rejects.toBeInstanceOf(AppError);expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences`).toHaveLength(0);
  await f.db.sql`UPDATE settings SET value=${f.db.sql.json({accepting:true})} WHERE key='admission'`;
  await f.db.sql`UPDATE scheduler_limits SET max_root_children=1 WHERE singleton`;
  await agents.orchestration.main({actor:{kind:'main',id:'external:'+sourceId},capabilities:['agent:spawn'],assertCurrent:async()=>{}},{action:'spawn',template_id:input.template_id,template_hash:input.template_hash,task:'Occupy this source child slot',idempotency_key:'capacity-holder'});
  await service.tick();await service.tick();expect(await f.db.sql`SELECT state,error_code FROM agent_routine_occurrences`).toEqual([{state:'failed',error_code:'capacity_exceeded'}]);expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(1);
  await service.pause();clock.value+=600_000;await service.tick();expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences`).toHaveLength(1);
 },30000);
 it('caps active routines at 50 across concurrent creates and checks resume without counting paused routines',async()=>{
  const {service,input}=await setup();
  const created=await Promise.allSettled(Array.from({length:51},(_,index)=>service.create(f.owner,{...input,name:'Routine '+index})));
  expect(created.filter(item=>item.status==='fulfilled')).toHaveLength(50);
  expect(created.filter(item=>item.status==='rejected')).toMatchObject([{reason:{code:'routine_active_limit'}}]);
  const first=(await service.list(f.owner)).items[0]!;
  await service.action(f.owner,first.id,'pause',{expected_revision:1});
  const replacement=await service.create(f.owner,{...input,name:'Replacement active routine'});
  await expect(service.action(f.owner,first.id,'resume',{expected_revision:2})).rejects.toMatchObject({code:'routine_active_limit'});
  await service.action(f.owner,replacement.id,'delete',{expected_revision:1});
  await service.action(f.owner,first.id,'resume',{expected_revision:2});
  expect((await service.list(f.owner)).items.filter(item=>item.state==='active')).toHaveLength(50);
 },30000);
 it('shares a durable 100-attempt rolling-hour ceiling across sources, counts failures and preserves over-limit history',async()=>{
  const {service,make,clock,input,sourceId,agents}=await setup(),historical=await service.create(f.owner,{...input,name:'Historical failed attempts'});
  await f.db.tx(async sql=>{
   for(let index=0;index<99;index++){
    const scheduled=clock.value-index,request={action:'spawn',template_id:input.template_id,template_hash:input.template_hash,task:input.task,idempotency_key:'routine:'+historical.id+':'+scheduled};
    await sql`INSERT INTO agent_routine_occurrences(id,routine_id,routine_revision,scheduled_at,attempted_at,source_connection_id,request,state,error_code) VALUES(${randomUUID()},${historical.id},1,${scheduled},${clock.value},${sourceId},${sql.json(request)},'failed','synthetic_failed_attempt')`;
   }
  });
  await service.action(f.owner,historical.id,'delete',{expected_revision:1});
  const secondSource=randomUUID();await setStandaloneControlCapabilities(f.store,{id:secondSource,label:'Second existing source',capabilities:['agent:spawn']});
  await service.create(f.owner,{...input,name:'First eligible source'});
  await service.create(f.owner,{...input,name:'Second eligible source',source_connection_id:secondSource});
  clock.value+=300_000;await service.tick();await service.tick();
  const current=await f.db.sql`SELECT routine_id,state,error_code,run_id FROM agent_routine_occurrences WHERE routine_id<>${historical.id}`;
  expect(current.filter(item=>item.state==='spawned')).toHaveLength(1);
  expect(current.filter(item=>item.state==='failed')).toMatchObject([{error_code:'routine_hourly_limit',run_id:null}]);
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(1);
  expect((await service.list(f.owner)).limits).toMatchObject({maxActiveRoutines:50,minIntervalSeconds:300,maxOccurrencesPerRollingHour:100,attemptsInRollingHour:100});
  const denied=current.find(item=>item.error_code==='routine_hourly_limit')!;
  expect((await service.list(f.owner)).items.find(item=>item.id===denied.routine_id)!.next_due_at).toBe(clock.value-300_000+3_600_000);
  await service.close();const restarted=make();await restarted.recover();await restarted.resume();await restarted.tick();
  expect((await restarted.list(f.owner)).limits.attemptsInRollingHour).toBe(100);
  await agents.cancel(f.owner,String(current.find(item=>item.run_id)!.run_id));
  // Saturated-window polling must retain one denial per routine, then resume after real attempts expire.
  for(let index=0;index<10;index++){clock.value+=300_000;await restarted.tick();}
  expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences WHERE routine_id=${denied.routine_id} AND error_code='routine_hourly_limit'`).toHaveLength(1);
  expect(await f.db.sql`SELECT 1 FROM agent_routine_occurrences WHERE error_code='routine_hourly_limit'`).toHaveLength(2);
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(1);
  expect((await restarted.list(f.owner)).limits.attemptsInRollingHour).toBe(100);
  clock.value+=300_000;await restarted.tick();
  expect((await restarted.list(f.owner)).limits.attemptsInRollingHour).toBe(3);
  clock.value+=300_000;await restarted.tick();
  expect((await restarted.list(f.owner)).limits.attemptsInRollingHour).toBe(2);
  expect(await f.db.sql`SELECT 1 FROM runs`).toHaveLength(3);
 },30000);
 it('requires a reviewed existing source and hash, rejects overrides, and uses optimistic edit revisions',async()=>{
  const {service,input,connectionId}=await setup();
  for(const invalid of [{...input,interval_seconds:299},{...input,interval_seconds:2592001},{...input,reviewed:false},{...input,permissions:['*']},{...input,model_connection_id:connectionId,model:spec.id}])await expect(service.create(f.owner,invalid)).rejects.toThrow();
  await expect(service.create(f.owner,{...input,source_connection_id:randomUUID()})).rejects.toMatchObject({code:'routine_source_unavailable'});
  await expect(service.create(f.owner,{...input,template_hash:'f'.repeat(64)})).rejects.toMatchObject({code:'routine_template_unavailable'});
  const row=await service.create(f.owner,input);await service.update(f.owner,row.id,{configuration:{...input,name:'Changed'},expected_revision:1});
  await expect(service.update(f.owner,row.id,{configuration:input,expected_revision:1})).rejects.toMatchObject({code:'revision_conflict'});
  for(const p of [{...f.owner,delegated:true as const},{...f.owner,kind:'agent' as const}])for(const call of [()=>service.list(p),()=>service.create(p,input),()=>service.update(p,row.id,{configuration:input,expected_revision:2}),()=>service.action(p,row.id,'delete',{expected_revision:2})])await expect(call()).rejects.toMatchObject({status:403});
 },30000);
 it('runs model-free reviewed templates only with an explicit valid central model selection',async()=>{
  const {service,clock,input,connectionId}=await setup();
  const worker=(await service.catalog(f.owner)).templates.find(item=>item.name==='general-worker')!;
  const task={...input,template_id:String(worker.id),template_hash:String(worker.content_hash)};
  await expect(service.create(f.owner,task)).rejects.toMatchObject({code:'provider_not_configured'});
  await expect(service.create(f.owner,{...task,model_connection_id:connectionId,model:'missing-model'})).rejects.toMatchObject({code:'provider_not_configured'});
  await service.create(f.owner,{...task,model_connection_id:connectionId,model:spec.id});clock.value+=300_000;await service.tick();
  const [occurrence]=await f.db.sql`SELECT state,agent_id FROM agent_routine_occurrences`;
  expect(occurrence!.state).toBe('spawned');
  const [profile]=await f.db.sql`SELECT profile FROM agent_versions WHERE agent_id=${occurrence!.agent_id}`;
  expect(profile!.profile).toMatchObject({modelConnectionId:connectionId,model:spec.id});
 },30000);
 it('requires a real owner session and CSRF, never delegated agent principals, on every management route',async()=>{
  const {service}=await setup(),app=Fastify(),auth=await createAuth(f.config,f.db),principals=new AgentPrincipalService(f.db,f.config.origin);
  try{
   principals.install(app);registerAgentRoutineRoutes(app,{routines:service,auth:principals.wrapAuth(auth)});
   app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:422).send({error:{code:error instanceof AppError?error.code:'invalid_input'}}));await app.ready();
   expect((await app.inject({method:'GET',url:'/api/agent-routines'})).statusCode).toBe(401);
   for(const actor of [{kind:'main' as const,id:randomUUID()},{kind:'subagent' as const,id:randomUUID()}]){
    const {token}=await principals.mint({actor,purpose:'tools'});
    for(const [method,url] of [['GET','/api/agent-routines'],['GET','/api/agent-routines/catalog'],['GET','/api/agent-routines/templates/'+randomUUID()+'/'+randomUUID()+'/'+'a'.repeat(64)],['GET','/api/agent-routines/'+randomUUID()+'/history'],['POST','/api/agent-routines'],['PUT','/api/agent-routines/'+randomUUID()],['POST','/api/agent-routines/'+randomUUID()+'/pause'],['POST','/api/agent-routines/'+randomUUID()+'/resume'],['DELETE','/api/agent-routines/'+randomUUID()]] as const)expect((await app.inject({method,url,headers:{authorization:'Bearer '+token},...method==='GET'?{}:{payload:{}}})).statusCode).toBe(403);
   }
  }finally{await app.close();}
  const isolated=await integrationFixture({ownerConfigured:false});
  try{
   const secret=await isolated.store.create('bootstrap-secret',randomBytes(32).toString('hex')),real=await createAuth(isolated.config,isolated.db),local='http://127.0.0.1:'+isolated.config.controlPort,authHeaders={host:new URL(local).host,origin:local};
   const bootstrap=await real.handler(new Request(local+'/api/owner/bootstrap',{method:'POST',headers:{...authHeaders,'content-type':'application/json'},body:JSON.stringify({username:'routine_owner',password:'Local-only-routine-test-123!',secret})}),{remoteAddress:'127.0.0.1'});expect(bootstrap.status).toBe(201);
   const login=await real.handler(new Request(local+'/api/auth/sign-in/username',{method:'POST',headers:{...authHeaders,'content-type':'application/json'},body:JSON.stringify({username:'routine_owner',password:'Local-only-routine-test-123!'})}));expect(login.status).toBe(200);
   const cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),headers=new Headers({...authHeaders,cookie});
   await expect(real.requireOwnerMutation(headers)).rejects.toMatchObject({status:403});
   const session=await(await real.handler(new Request(local+'/api/owner/session',{headers:{...authHeaders,cookie}}))).json() as {csrfToken:string};headers.set('x-agent-os-csrf',session.csrfToken);
   expect((await real.requireOwnerMutation(headers)).delegated).not.toBe(true);
   const ownerApp=Fastify(),isolatedRoutines=new AgentRoutineService(isolated.db,isolated.store,service.orchestration);
   try{
    ownerApp.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:422).send({error:{code:error instanceof AppError?error.code:'invalid_input'}}));
    registerAgentRoutineRoutes(ownerApp,{routines:isolatedRoutines,auth:real});await ownerApp.ready();
    expect((await ownerApp.inject({method:'GET',url:'/api/agent-routines',headers:{cookie}})).statusCode).toBe(200);
    expect((await ownerApp.inject({method:'POST',url:'/api/agent-routines',headers:{cookie,origin:isolated.config.origin},payload:{}})).statusCode).toBe(403);
    expect((await ownerApp.inject({method:'POST',url:'/api/agent-routines',headers:{cookie,origin:isolated.config.origin,'x-agent-os-csrf':session.csrfToken},payload:{}})).statusCode).toBe(422);
   }finally{await ownerApp.close();await isolatedRoutines.close();}
  }finally{await isolated.close();}
 },60000);
});
