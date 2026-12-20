import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {z} from 'zod';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,type NativeModels} from '../../apps/control/src/native-agent.ts';
import type {RouterConnection} from '../../apps/control/src/native-model-router.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {nativeSpec,scriptedModel,systemPromptOf,type Turn} from './native-model.ts';

/*
 * Reset passes inside a run (native-failover.ts `recover` and native-agent.ts `nextAttempt` → reset-passes.ts `exhausted`): a run
 * whose account ran out of quota asks the reset-pass service; when the limit was reset the run goes on with the same account and
 * its transcript, otherwise it moves or ends as before.
 * The service itself is a fake here (its rules are in reset-passes.test.ts); nothing reaches a provider.
 */
const A='11111111-1111-4111-8111-111111111111',B='22222222-2222-4222-8222-222222222222';
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name,provider:'anthropic',api:'anthropic-messages',reasoning:true});
const claude=[spec('claude-haiku-5-5','Claude Haiku 5.5'),spec('claude-opus-5-5','Claude Opus 5.5')];
const account=(id:string,label:string):RouterConnection=>({id,label,providerId:'anthropic',methodId:'oauth',status:'configured',models:claude.map(({id:model,name})=>({id:model,name}))});
const spentError:Turn={fail:{message:'429 rate_limit_error: usage limit reached',code:'rate_limited'}};

describe('a run and the reset passes of its account',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await writeEagerTools(f.store,[]);workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:(connectionId:string)=>Turn,accounts:RouterConnection[]){
  const served:string[]=[];
  let current='';
  const base=scriptedModel(()=>decide(current),claude);
  const api:NativeModels={
   connections:async()=>({items:accounts}),
   models:async()=>({items:claude}),
   async *streamApproved(connectionId,modelId,request:ModelStreamRequest,authority,limit){
    current=connectionId;
    if(!systemPromptOf(request).startsWith('You write the title'))served.push(connectionId);
    yield* base.api.streamApproved(connectionId,modelId,request,authority,limit);
   },
  };
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});},failover:{backoffMs:[0]}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId:A,model:'claude-opus-5-5',restrictToWorkspace:false,fallbacks:[]});
  return {service,served};
 }
 const ask=async(service:NativeAgentService,message:string)=>{const session=await service.createSession({});return service.completion((await service.submit(session.id,{message,idempotencyKey:message})).runId,AbortSignal.timeout(20_000));};

 it('goes on with the same account once its limit was reset, asking the service exactly once',async()=>{
  let reset=false;const asked:[string,string|null|undefined][]=[];
  const {service,served}=await make(()=>reset?{text:'초기화 뒤에 끝냄'}:spentError,[account(A,'Claude')]);
  service.resetPasses={exhausted:async(connectionId,otherId)=>{asked.push([connectionId,otherId]);reset=true;return true;}};
  expect(await ask(service,'안녕')).toMatchObject({state:'succeeded',finalText:'초기화 뒤에 끝냄'});
  expect(asked).toEqual([[A,null]]);
  expect(new Set(served)).toEqual(new Set([A]));
 },30000);
 it('continues the same run after a turn: the tool that already ran is not run again',async()=>{
  let reset=false,turn=0;const asked:string[]=[];
  const {service,served}=await make(()=>++turn===1?{tools:[{name:'list_dir',args:{path:'.'}}]}:reset?{text:'이어서 끝냄'}:spentError,[account(A,'Claude')]);
  service.resetPasses={exhausted:async connectionId=>{asked.push(connectionId);reset=true;return true;}};
  const session=await service.createSession({});
  expect(await service.completion((await service.submit(session.id,{message:'목록',idempotencyKey:'목록'})).runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'이어서 끝냄'});
  expect(asked).toEqual([A]);
  expect(served).toEqual([A,A,A]);
  const events=(await service.detail(session.id)).events;
  expect(events.filter(event=>event.type==='tool.start')).toHaveLength(1);
  expect(events.filter(event=>event.type==='run.retry').map(event=>event.payload)).toMatchObject([{change:'account',kind:'quota',connectionLabel:'Claude',reason:expect.stringContaining('초기화권 사용')}]);
 },30000);
 it('ends as before when the service uses nothing (no pass, another mode, a refusal)',async()=>{
  const asked:string[]=[];
  const {service}=await make(()=>spentError,[account(A,'Claude')]);
  service.resetPasses={exhausted:async connectionId=>{asked.push(connectionId);return false;}};
  expect(await ask(service,'안녕')).toMatchObject({state:'failed'});
  expect(asked.length).toBeGreaterThanOrEqual(1);
  expect(new Set(asked)).toEqual(new Set([A]));
 },30000);
 it('names the account the run would move to, and a failing service never breaks the run',async()=>{
  const asked:[string,string|null|undefined][]=[];
  const {service,served}=await make(connectionId=>connectionId===A?spentError:{text:'B가 끝냄'},[account(A,'Claude A'),account(B,'Claude B')]);
  // The real service refuses here (another subscription can take the run); this one throws to show the run does not depend on it.
  service.resetPasses={exhausted:async(connectionId,otherId)=>{asked.push([connectionId,otherId]);throw new Error('fake failure');}};
  expect(await ask(service,'안녕')).toMatchObject({state:'succeeded',finalText:'B가 끝냄'});
  expect(served.at(-1)).toBe(B);
  for(const [connectionId,otherId] of asked){expect(connectionId).toBe(A);expect(otherId).toBe(B);}
 },30000);
});
