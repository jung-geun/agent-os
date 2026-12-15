import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {NativeEvent} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts} from './native-model.ts';

// A channel follows one run and its children through `watch`: recorded steps first, then live ones, each once and in order.
describe('native agent run watch',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);

 it('delivers the run and its child agent, replayed and live, without gaps or duplicates',async()=>{
  const model=scriptedModel(request=>{
   const results=toolResults(request);
   if(systemPromptOf(request).includes('coding agent started by AgentOS Agent'))return results.length?{text:'child done'}:{tools:[{name:'todo_write',args:{todos:[{content:'파일 쓰기',status:'in_progress'}]}}]};
   if(userTexts(request).at(-1)==='다른 요청')return {text:'other done'};
   if(!results.length)return {tools:[{name:'spawn_agent',args:{role:'coding',task:'write a file'}}]};
   const spawned=results.find(item=>item.name==='spawn_agent'),waited=results.find(item=>item.name==='wait_agent');
   if(!waited)return {tools:[{name:'wait_agent',args:{runId:/agent ([0-9a-f-]{36})/.exec(spawned!.text)![1]}}]};
   return {text:'parent done'};
  });
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=await service.createSession({});
  // An unrelated run in the same session must not reach the watcher.
  const other=await service.submit(session.id,{message:'다른 요청',idempotencyKey:randomUUID()});
  await service.completion(other.runId,AbortSignal.timeout(20_000));
  const accepted=await service.submit(session.id,{message:'위임해줘',idempotencyKey:randomUUID()});
  const live:NativeEvent[]=[];
  const stop=await service.watch(accepted.runId,event=>live.push(event));
  const result=await service.completion(accepted.runId,AbortSignal.timeout(20_000));
  stop();
  expect(result).toMatchObject({state:'succeeded',finalText:'parent done'});
  const seqs=live.map(event=>event.seq);
  expect(seqs).toEqual([...new Set(seqs)].sort((a,b)=>a-b));
  expect(live.every(event=>event.runId===accepted.runId||event.parentRunId===accepted.runId)).toBe(true);
  expect(live[0]).toMatchObject({runId:accepted.runId,type:'run.queued'});
  const child=live.find(event=>event.parentRunId===accepted.runId)!;
  expect(child.role).toBe('coding');
  expect(live.filter(event=>event.runId===child.runId).map(event=>event.type)).toEqual(expect.arrayContaining(['run.started','tool.start','message.final','run.finished']));
  expect(live.at(-1)).toMatchObject({runId:accepted.runId,type:'run.finished'});
  // Watching a finished run replays exactly what was recorded.
  const replay:NativeEvent[]=[];
  (await service.watch(accepted.runId,event=>replay.push(event)))();
  expect(replay.map(event=>event.seq)).toEqual(seqs);
  await expect(service.watch(randomUUID(),()=>undefined)).rejects.toMatchObject({status:404});
 },60_000);
});
