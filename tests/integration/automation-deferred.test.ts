import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {connectionId as paidId,nativeSpec,scriptedModel,nativeLightSpec} from './native-model.ts';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {Database} from '@agent-os/db';
import {AutomationService,type AutomationAgent} from '../../apps/control/src/automation.ts';
import {deferredStore} from '../../apps/control/src/automation-deferred.ts';
import {leadership} from '../../apps/control/src/control-generation.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';

const connectionId='b8bcb57d-0730-47b4-bf4b-b88006cdf376',model='same-model';
describe('quota reset deferral',{timeout:60_000},()=>{
 let f:IntegrationFixture,other:Database,services:AutomationService[],now:number,reset:number|undefined,used:number,calls:unknown[],methodId:string,refuse:Error|undefined;
 const savedLeadership=leadership.isLeader;
 beforeEach(async()=>{
  f=await integrationFixture();other=new Database(f.config.databasePath);services=[];
  now=Date.parse('2026-01-01T00:00:00Z');reset=now+90_000;used=100;calls=[];methodId='oauth';refuse=undefined;
 },60_000);
 afterEach(async()=>{leadership.isLeader=savedLeadership;for(const service of services)await service.close();await other.close();await f.close();},60_000);
 async function start(db=f.db){
  const agent:AutomationAgent={
   automationQuotaSnapshot:async()=>({status:'configured',methodId,account:{usage:{checkedAt:new Date(now).toISOString(),fiveHour:{usedPercent:used,...reset?{resetsAt:reset/1000}:{}}}}}),
   createSession:async()=>({id:'test-session'}),getSession:async()=>({connectionId,model,parentSessionId:null}),
   setSessionModel:async(_id,target)=>({...target,parentSessionId:null}),
   submit:async(_id,input,requester)=>{calls.push({input,requester});return {runId:'test-run'};},
   startQuotaRetry:async(_id,input,automationId,binding)=>{if(refuse)throw refuse;calls.push({input,automationId,binding});return {runId:'test-run'};},
   completion:async()=>({state:'succeeded',finalText:'done',errorMessage:null}),
  };
  const service=new AutomationService({store:f.store,deferredStore:deferredStore(db),liveRoot:f.root,agent,now:()=>new Date(now),timers:false});
  services.push(service);await service.start();return service;
 }
 const create=(service:AutomationService,extra:Record<string,unknown>={})=>service.create({name:'quota',trigger:{type:'event',event:'run.finished'},action:{type:'agent',prompt:'test',sessionMode:'new',connectionId,model},retryAfterQuotaReset:true,...extra});
 async function reject(service:AutomationService,id:string){await service.runNow(id);await service.idle();expect(calls).toHaveLength(0);}
 it('survives a restart and submits exactly once on the configured plan after jitter',async()=>{
  const old=await start(),{id}=await create(old);await reject(old,id);
  const pending=old.get(id).deferred!;expect(Date.parse(pending.at)-reset!).toBeGreaterThanOrEqual(5_000);expect(Date.parse(pending.at)-reset!).toBeLessThanOrEqual(20_000);
  await old.close();const current=await start(other);expect(current.get(id).deferred).toEqual(pending);
  now=Date.parse(pending.at)-1;await current.tick();await current.idle();expect(calls).toHaveLength(0);
  now++;used=10;await current.tick();await current.idle();await current.tick();
  expect(calls).toHaveLength(1);expect(calls[0]).toMatchObject({automationId:id,binding:{connectionId,model}});
  expect(current.get(id).deferred).toBeUndefined();expect(current.historyOf(id).items.map(item=>item.status)).toEqual(['ok','failed']);
 });
 it('takes over the durable state with a single atomic claim even across two open generations',async()=>{
  const old=await start(),{id}=await create(old);
  leadership.isLeader=()=>false;const next=await start(other);
  leadership.isLeader=()=>true;await reject(old,id);expect(next.get(id).deferred).toBeUndefined();
  const pending=old.get(id).deferred!;await next.takeOver();expect(next.get(id).deferred).toEqual(pending);
  now=Date.parse(pending.at);used=10;
  await Promise.all([old.tick(),next.tick()]);await Promise.all([old.idle(),next.idle()]);expect(calls).toHaveLength(1);
 });
 it('does not replace a pending cron retry when restarting from an older tick checkpoint',async()=>{
  const old=await start(),{id}=await create(old,{trigger:{type:'cron',expr:'*/10 * * * *',timezone:'UTC',missed:'run_once'}});
  now+=600_000;reset=now+90_000;
  await old.tick();await old.idle();
  const pending=old.get(id).deferred;expect(pending).toBeDefined();
  await old.close();
  await f.store.set('automation-cron-state.json',JSON.stringify({checkedAt:now-60_000}));
  const current=await start(other);await current.idle();
  expect(current.get(id).deferred).toEqual(pending);
  expect(current.historyOf(id).items).toHaveLength(1);
 });
 it('keeps only the first pending retry when manual occurrences are refused twice',async()=>{
  const service=await start(),{id}=await create(service);
  await reject(service,id);const pending=service.get(id).deferred;
  expect(pending).toBeDefined();
  reset=now+120_000;await reject(service,id);
  expect(service.get(id).deferred).toEqual(pending);
  expect((await deferredStore(other).list()).get(id)?.at).toBe(pending?.at);
 });
 it('pins the native run to the original model and never falls over to a paid default',async()=>{
  let mainFails=true;
  const fake=scriptedModel(()=>mainFails?{fail:{message:'provider down',code:'x'}}:{text:'예약 실행 완료'},[nativeSpec,nativeLightSpec]),offered=[nativeSpec,nativeLightSpec].map(({id,name})=>({id,name}));
  const available=(id:string,methodId:string)=>({id,providerId:'anthropic',status:'configured',methodId,models:offered});
  fake.api.connections=async()=>({items:[available(paidId,'api-key'),available(connectionId,methodId)]});
  fake.api.automationConnectionSnapshot=async()=>[available(connectionId,methodId)];
  const stream=fake.api.streamApproved,requested:string[]=[];
  fake.api.streamApproved=(id,...args)=>{requested.push(id);return stream(id,...args);};
  const workspaceRoot=join(f.config.home,'native-workspace');await mkdir(workspaceRoot,{recursive:true});
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:fake.api,store:f.store,audit:async()=>{}});
  try{
   await agent.start();await agent.updateConfig({enabled:true,connectionId:paidId,model:nativeSpec.id,restrictToWorkspace:false});
   const session=await agent.createSession({title:'test'});
   const binding={connectionId,model:nativeSpec.id};
   const a=await agent.startQuotaRetry(session.id,{message:'test',idempotencyKey:'automation-quota:attempt-1'},'test',binding);
   expect((await agent.completion(a.runId)).state).toBe('failed');
   expect(requested).toEqual([connectionId]);
   const subscriptionMethod=methodId;
   methodId='api-key';
   const b=await agent.startQuotaRetry(session.id,{message:'test again',idempotencyKey:'automation-quota:attempt-2'},'test',binding);
   expect((await agent.completion(b.runId)).state).toBe('failed');
   expect(requested).toEqual([connectionId]);
   methodId=subscriptionMethod;mainFails=false;
   const c=await agent.startQuotaRetry(session.id,{message:'test succeeds',idempotencyKey:'automation-quota:attempt-3'},'test',binding);
   expect((await agent.completion(c.runId)).state).toBe('succeeded');
   await agent.whenIdle();
   expect(requested).toEqual([connectionId,connectionId]);
   expect(fake.titleRequests).toHaveLength(0);
  }finally{await agent.close();}
 });
 it('records why a retry could not start at once, and does not try again',async()=>{
  const service=await start(),{id}=await create(service);await reject(service,id);
  now=Date.parse(service.get(id).deferred!.at);used=0;refuse=new Error('대화에서 다른 작업이 진행 중입니다.');
  await service.tick();await service.idle();
  expect(calls).toHaveLength(0);
  expect(service.historyOf(id).items[0]).toMatchObject({status:'skipped',detail:'overlap',excerpt:expect.stringContaining('대화에서 다른 작업이 진행 중입니다.') as string});
  refuse=undefined;now+=600_000;await service.tick();await service.idle();
  expect(calls).toHaveLength(0);expect(service.get(id).deferred).toBeUndefined();
 });
 it('after a rollback: what the older version changed or ran meanwhile ends the pending retry',async()=>{
  for(const change of ['edited','ran','deleted','nothing'] as const){
   const service=await start(),{id}=await create(service,{name:'quota '+change});await reject(service,id);
   const pending=service.get(id).deferred!;await service.close();
   // v0.1.50 reads and writes these files alone: strict items without the retry option, and the shared history.
   const items=JSON.parse((await f.store.get('automations.json'))!) as {id:string;updatedAt:string}[];
   expect(JSON.stringify(items)).not.toContain('retryAfterQuotaReset');
   if(change==='edited')await f.store.set('automations.json',JSON.stringify(items.map(item=>item.id===id?{...item,updatedAt:new Date(now+1000).toISOString()}:item)));
   if(change==='deleted')await f.store.set('automations.json',JSON.stringify(items.filter(item=>item.id!==id)));
   if(change==='ran'){
    const saved=JSON.parse((await f.store.get('automation-history.json'))!) as {history:Record<string,{id:string;startedAt:string}[]>};
    saved.history[id]!.push({...saved.history[id]![0]!,id:'later',startedAt:new Date(now+1000).toISOString()});
    await f.store.set('automation-history.json',JSON.stringify({...saved,history:{...saved.history,[id]:saved.history[id]!.map(entry=>({...entry,reason:'event'}))}}));
   }
   const back=await start(other);now=Date.parse(pending.at);used=0;calls=[];
   await back.tick();await back.idle();
   expect(calls,change).toHaveLength(change==='nothing'?1:0);
   expect((await deferredStore(other).list()).size).toBe(0);
   await back.close();services=[];used=100;reset=now+90_000;calls=[];
  }
 });
 it('leaves the option out of an archived definition, which an older version must be able to restore',async()=>{
  const service=await start(),{id}=await create(service);
  expect(service.definition(id)).not.toHaveProperty('retryAfterQuotaReset');expect(service.get(id).retryAfterQuotaReset).toBe(true);
 });
 it.each(['edit','disable','delete','cancel','earlier-cron','off','unknown','still-exhausted','changed-plan','event'] as const)('does not loop or submit for %s',async scenario=>{
  const service=await start();
  if(scenario==='unknown')reset=undefined;
  const item=await create(service,scenario==='earlier-cron'?{trigger:{type:'cron',expr:'* * * * *',timezone:'UTC'}}:scenario==='off'?{retryAfterQuotaReset:false}:{});
  await reject(service,item.id);
  if(scenario==='earlier-cron'||scenario==='off'||scenario==='unknown'){expect(service.get(item.id).deferred).toBeUndefined();return;}
  const pending=service.get(item.id).deferred!;expect(pending).toBeDefined();
  if(scenario==='edit')await service.update(item.id,{name:'edited'});
  if(scenario==='disable')await service.update(item.id,{enabled:false});
  if(scenario==='delete')await service.remove(item.id);
  if(scenario==='cancel')await service.cancelDeferred(item.id);
  if(scenario==='event'){reset=undefined;await service.handleEvent({event:'run.finished',data:{},at:new Date(now).toISOString()});await service.idle();}
  now=Date.parse(pending.at);
  if(scenario==='still-exhausted')reset=now+90_000;
  else if(scenario==='changed-plan')methodId='api-key';
  else used=0;
  await service.tick();await service.idle();await service.tick();
  expect(calls).toHaveLength(0);expect(service.list().items.find(entry=>entry.id===item.id)?.deferred).toBeUndefined();
  if(scenario==='still-exhausted')expect(service.historyOf(item.id).items).toHaveLength(2);
 });
});
