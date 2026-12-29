import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {AppError} from '@agent-os/contracts';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {RestartService} from '../../apps/control/src/agentos-restart.ts';
import {activeMaintenanceMarker,OperatorService,registerOperatorRoutes,transientMaintenanceMarker} from '../../apps/control/src/operator.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

describe('maintenance admission recovery (temporary home only)',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined;
 const full=()=>Object.assign(new Error('No space left on device'),{code:'ENOSPC'});
 beforeEach(async()=>{f=await integrationFixture();},60_000);
 afterEach(async()=>{vi.useRealTimers();await agent?.close();agent=undefined;await f.close();},60_000);
 async function start(){
  const model=scriptedModel(()=>({text:'완료'})),workspaceRoot=join(f.config.home,'native-workspace');
  await mkdir(workspaceRoot,{recursive:true});
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 }
 it('expires an abandoned graceful restart without releasing a distinct operator fence',async()=>{
  const native=await start();vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
  await native.pause('graceful-1',100);
  await native.cancelDrain('stale-restart');
  expect(await native.blocker()).toContain('재시작 준비');
  await native.pauseForOperator();
  await vi.advanceTimersByTimeAsync(100);
  expect(await native.blocker()).toContain('운영자 정비');
  await native.resume();expect(await native.blocker()).toBeNull();
  await expect(native.drainForRestart({upgradeId:'graceful-1',kind:'restart'},{requireWait:true})).rejects.toMatchObject({status:409});
 });
 it('opens admission when a graceful restart checkpoint fails with ENOSPC',async()=>{
  const native=await start(),session=await native.createSession({title:'recovery'});
  const set=f.store.setAtomic.bind(f.store),save=vi.spyOn(f.store,'setAtomic').mockImplementation((name,value)=>name==='native-agent-resume.json'?Promise.reject(full()):set(name,value));
  const restart=new RestartService({agent:native,db:f.db,store:f.store,audit:async()=>{},spawnRunner:()=>{},waitMs:0});
  try{
   await expect(restart.prepare({action:'prepare',id:'failed-restart',mode:'graceful'})).rejects.toMatchObject({code:'ENOSPC'});
   expect((await native.status(session.id)).maintenance).toBeNull();
   const result=await native.submit(session.id,{message:'새 작업',idempotencyKey:'after-enospc'});
   await vi.waitFor(async()=>{const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${result.runId}`;expect(row?.state).toBe('succeeded');});
  }finally{save.mockRestore();}
 });
 it('rolls back a prepared release drain without opening an independent operator fence',async()=>{
  const native=await start();
  await native.suspendForHandover({upgradeId:'release-1',graceMs:0});
  await native.pauseForOperator();
  await native.cancelReleaseDrain();
  expect(await native.blocker()).toContain('운영자 정비');
  await native.resume();expect(native.maintenance()).toBeNull();
 });
 it('retries a timed-out operator lease without bypassing the physical fences',async()=>{
  const operator=new OperatorService(f.db),resume=vi.fn(async()=>{});
  operator.add({pause:async()=>{},resume});
  await operator.resume();resume.mockClear();
  let settled=false;
  operator.setRetirementFence(async()=>{if(!settled)throw new Error('Custody unconfirmed');});
  const failure=Promise.withResolvers<void>();operator.onRecoveryError=()=>failure.resolve();
  const pause=await operator.quiesce({explicit:true,ttlMs:10});
  expect(pause.maintenance).toMatchObject({reason:expect.stringContaining('운영자 정비'),expiresAt:expect.any(Number)});
  await failure.promise;
  expect(operator.isAccepting()).toBe(false);expect(resume).not.toHaveBeenCalled();
  settled=true;await operator.retryRecovery();
  expect(operator.isAccepting()).toBe(true);expect(resume).toHaveBeenCalledOnce();
 });
 it('honors a live maintenance owner, ignores a recycled PID and preserves intentional down',async()=>{
  const lease=await transientMaintenanceMarker('backup');
  await f.store.set('operator-paused',lease);
  expect(await activeMaintenanceMarker(f.store)).toBe(lease);
  await f.store.set('operator-paused',JSON.stringify({...JSON.parse(lease),started:'earlier process'}));
  expect(await activeMaintenanceMarker(f.store)).toBeUndefined();
  await f.store.set('operator-paused','down');
  expect(await activeMaintenanceMarker(f.store)).toBe('down');
 });
 describe('/continue',()=>{
  /** A conversation whose newest run was cut off, as a restart leaves it, with its agent behind a real operator. */
  async function stopped(){
   const native=await start(),session=await native.createSession({title:'stopped'}),{runId}=await native.submit(session.id,{message:'긴 작업',idempotencyKey:'long'});
   await vi.waitFor(async()=>{const [row]=await f.db.sql`SELECT state FROM native_runs WHERE id=${runId}`;expect(row?.state).toBe('succeeded');});
   await native.whenIdle();
   await f.db.sql`UPDATE native_runs SET state='interrupted',error_code='restart_interrupted' WHERE id=${runId}`;
   const operator=new OperatorService(f.db);
   operator.add({pause:()=>native.pauseForOperator(),resume:()=>native.resume()});
   operator.maintenanceMarker=()=>activeMaintenanceMarker(f.store);
   native.operatorMaintenance=()=>operator.maintenance();native.recoverOperatorAdmission=()=>operator.retryRecovery();
   await operator.resume();
   return {native,operator,session};
  }
  const continued=async(id:string)=>(await f.db.sql`SELECT prompt FROM native_runs WHERE session_id=${id} AND idempotency_key LIKE 'resume:%'`).map(row=>String(row.prompt));
  it('opens admission an ended maintenance left closed, then continues with the note',async()=>{
   const {native,operator,session}=await stopped();
   await operator.quiesce();
   expect(await native.blocker(session.id)).not.toBeNull();
   const answer=await native.sideCommand({message:'/continue 테스트만 마무리',sessionId:session.id});
   expect(answer).toMatchObject({command:'continue',text:expect.stringContaining('이어서 진행합니다')});
   expect(operator.isAccepting()).toBe(true);
   expect(await continued(session.id)).toEqual([expect.stringContaining('소유자 메모: 테스트만 마무리')]);
  });
  it('leaves a maintenance somebody still owns alone and says why',async()=>{
   const {native,operator,session}=await stopped();
   await f.store.set('operator-paused','down');await operator.quiesce();
   expect((await native.sideCommand({message:'/continue',sessionId:session.id})).text).toContain('이어서 진행하지 못했습니다');
   expect(operator.isAccepting()).toBe(false);expect(await continued(session.id)).toEqual([]);
  });
  it('never opens admission for someone who is not a manager',async()=>{
   const {native,operator,session}=await stopped();
   await operator.quiesce();
   await native.sideCommand({message:'/continue',sessionId:session.id},{kind:'discord',userId:'100000000000000001',manager:false});
   expect(operator.isAccepting()).toBe(false);expect(await continued(session.id)).toEqual([]);
  });
  it('reads what looks like a session id as a note, and has nothing to do after finished work',async()=>{
   const {native,session}=await stopped();
   expect((await native.sideCommand({message:'/continue beef',sessionId:session.id})).text).toContain('이어서 진행합니다');
   expect(await continued(session.id)).toEqual([expect.stringContaining('소유자 메모: beef')]);
   await vi.waitFor(async()=>expect((await f.db.sql`SELECT 1 FROM native_runs WHERE state IN ('queued','running')`).length).toBe(0));
   await native.whenIdle();
   expect((await native.sideCommand({message:'/continue',sessionId:session.id})).text).toContain('이어서 진행하지 못했습니다');
  });
  it('passes the maintenance gate for continuations only',async()=>{
   const app=Fastify(),operator=new OperatorService(f.db),id='00000000-0000-4000-8000-000000000001';
   app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({}));
   await registerOperatorRoutes(app,{operator,store:f.store});
   for(const path of ['/api/native-agent/side','/api/cli/side','/api/native-agent/sessions/:id/resume','/api/cli/sessions/:id/resume','/api/native-agent/sessions/:id/messages'])app.post(path,async()=>({ok:true}));
   const post=async(url:string,payload:object={})=>(await app.inject({method:'POST',url,payload})).statusCode;
   try{
    for(const root of ['/api/native-agent','/api/cli']){
     expect(await post(root+'/sessions/'+id+'/resume')).toBe(200);
     expect(await post(root+'/side',{message:'/continue 메모'})).toBe(200);
     expect(await post(root+'/side',{message:'/model gpt-6'})).toBe(503);
     expect(await post(root+'/side')).toBe(503);
    }
    expect(await post('/api/native-agent/sessions/'+id+'/messages')).toBe(503);
    await operator.resume();
    expect(await post('/api/native-agent/side',{message:'/model gpt-6'})).toBe(200);
   }finally{await app.close();}
  });
 });
});
