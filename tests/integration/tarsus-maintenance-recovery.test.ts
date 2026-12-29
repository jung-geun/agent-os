import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {RestartService} from '../../apps/control/src/agentos-restart.ts';
import {activeMaintenanceMarker,OperatorService,transientMaintenanceMarker} from '../../apps/control/src/operator.ts';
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
});
