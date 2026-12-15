import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {budgets,NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,type Turn} from './native-model.ts';

// A long task re-reads its whole cached conversation every turn; those cache reads must not use up the run's token budget.
describe('native agent run budget',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>Turn){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return service;
 }

 it('does not count cache reads: a long run over a large cached context finishes',async()=>{
  // Each turn reads far more than the budget split over the turns: counted in full it would stop after a few turns.
  const steps=12,cacheRead=Math.ceil(budgets.main.maxTokens/4);
  const service=await make(request=>toolResults(request).length<steps?{tools:[{name:'list_dir',args:{path:'.'}}],cacheRead}:{text:'끝',cacheRead});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'길게 일해줘',idempotencyKey:'b1'});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'끝'});
  const [run]=(await service.detail(session.id)).runs;
  // The run still reports everything the provider read, cache included.
  expect(run!.totalTokens).toBeGreaterThan(budgets.main.maxTokens);
  expect(run!.turns).toBe(steps+1);
 });

 it('stops a run whose new tokens pass the budget by asking whether to continue, instead of failing',async()=>{
  const service=await make(()=>({tools:[{name:'list_dir',args:{path:'.'}}],input:Math.ceil(budgets.main.maxTokens/3)}));
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'끝없이',idempotencyKey:'b2'});
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  expect(result.state).toBe('succeeded');
  expect(result.ask?.question).toContain('토큰 한도');
  // It went no further than the budget allows (main runs fail only far past it).
  expect((await service.detail(session.id)).runs[0]!.turns).toBeLessThanOrEqual(5);
 });
});
