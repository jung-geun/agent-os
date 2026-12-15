import {randomUUID} from 'node:crypto';
import {appendFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AgentProfile,type ModelStreamEvent} from '@agent-os/contracts';
import {payloadHash} from '@agent-os/contracts/security';
import {dispatchModel} from '../../apps/control/src/model-dispatch.ts';
import {claimNext} from '../../apps/control/src/scheduler.ts';
import {integrationFixture,seedAgent,seedRun,profile,type IntegrationFixture} from './fixtures.ts';
import type {RunnerModelRequest} from '../../apps/control/src/runner-client.ts';

const spec={id:'local-chat',name:'Local chat',api:'openai-completions',provider:'local',contextWindow:4096,maxTokens:100,reasoning:false,input:['text'] as ('text'|'image')[],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const done:ModelStreamEvent={type:'done',message:{usage:{input:2,output:3,cacheRead:0,cacheWrite:0,totalTokens:5}}};
async function collect(events:AsyncIterable<ModelStreamEvent>){for await(const _event of events){}}

describe('paid model invocation authority',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f?.close();},60000);
 async function ready(maxTurns=5,maxTokens=10000){
  const agent=await seedAgent(f),connectionId=randomUUID(),upstream=randomUUID();
  const pinned=AgentProfile.parse({...profile,authMode:'connection',provider:'local',model:spec.id,modelConnectionId:connectionId,modelSpec:spec,limits:{maxTurns,maxTokens,timeoutMs:60000}});
  const sessionId=randomUUID();
  await f.db.tx(async sql=>{
   await sql`INSERT INTO agent_versions(agent_id,version,profile,profile_hash,created_by) VALUES(${agent.id},2,${sql.json(pinned)},${payloadHash(pinned)},${f.owner.id})`;
   await sql`UPDATE agents SET profile_version=2 WHERE id=${agent.id}`;
   await sql`INSERT INTO sessions(id,agent_id,profile_version,harness,created_by) VALUES(${sessionId},${agent.id},2,'pi',${f.owner.id})`;
   await sql`UPDATE sandboxes SET upstream_id=${upstream} WHERE id=${agent.sandboxId}`;
  });
  const runId=await seedRun(f,agent,{state:'running',sessionId,limits:pinned.limits});
  const request:RunnerModelRequest={agentId:agent.id,sandboxId:upstream,generation:1,runId,leaseEpoch:1,requestId:randomUUID(),context:{messages:[]},options:{maxTokens:100}};
  return {pinned,request};
 }
 it('admits one physical effect for simultaneous requests and rejects the same ID after completion',async()=>{
  const {pinned,request}=await ready(),entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),effect=join(f.root,'model-effects');
  const models={resolveProfile:async()=>pinned.modelSpec,async *stream(){await appendFile(effect,'charged\n');entered.resolve();await release.promise;yield done;}};
  const first=collect(dispatchModel(f.db,models,request,new AbortController().signal));
  await entered.promise;
  await expect(collect(dispatchModel(f.db,models,request,new AbortController().signal))).rejects.toMatchObject({code:'operation_uncertain'});
  release.resolve();await first;
  await expect(collect(dispatchModel(f.db,models,request,new AbortController().signal))).rejects.toMatchObject({code:'operation_uncertain'});
  expect(await readFile(effect,'utf8')).toBe('charged\n');
  const [row]=await f.db.sql`SELECT state,total_tokens FROM model_requests WHERE id=${request.requestId}`;
  expect(row?.state).toBe('completed');expect(Number(row?.total_tokens)).toBe(5);
 });
 it('rejects stale generations before a model effect and preserves an ambiguous invocation instead of replaying it',async()=>{
  const {pinned,request}=await ready(),effects:string[]=[];
  const models={resolveProfile:async()=>pinned.modelSpec,async *stream(){effects.push('started');throw new Error('Connection lost after request dispatch');yield done;}};
  await expect(collect(dispatchModel(f.db,models,{...request,generation:2},new AbortController().signal))).rejects.toMatchObject({code:'runtime_identity_mismatch'});
  expect(effects).toEqual([]);
  await expect(collect(dispatchModel(f.db,models,request,new AbortController().signal))).rejects.toThrow('Connection lost');
  await expect(collect(dispatchModel(f.db,models,{...request,requestId:randomUUID()},new AbortController().signal))).rejects.toMatchObject({code:'operation_uncertain'});
  expect(effects).toEqual(['started']);
  expect((await f.db.sql`SELECT state FROM model_requests WHERE id=${request.requestId}`)[0]?.state).toBe('interrupted');
 });
 it('uses durable provider usage to stop a subsequent turn at the run token budget',async()=>{
  const {pinned,request}=await ready(5,1100),effects:string[]=[];
  const models={resolveProfile:async()=>pinned.modelSpec,async *stream(_profile:AgentProfile,input:RunnerModelRequest|{options:{maxTokens?:number}}){effects.push('started');expect(input.options.maxTokens).toBe(46);yield {type:'done',message:{usage:{input:1000,output:46,cacheRead:0,cacheWrite:0,totalTokens:1046}}};}};
  await collect(dispatchModel(f.db,models,request,new AbortController().signal));
  await expect(collect(dispatchModel(f.db,models,{...request,requestId:randomUUID()},new AbortController().signal))).rejects.toMatchObject({code:'budget_exceeded'});
  expect(effects).toEqual(['started']);
 });
 it('keeps an accepted run queued until native authentication releases its admission fence',async()=>{
  const agent=await seedAgent(f),runId=await seedRun(f,agent);
  await f.db.sql`INSERT INTO settings(key,value) VALUES(${'native-auth:'+agent.id},${f.db.sql.json({status:'connecting',busy:true})})`;
  expect(await claimNext(f.db)).toBeNull();
  expect((await f.db.sql`SELECT state FROM runs WHERE id=${runId}`)[0]?.state).toBe('queued');
  await f.db.sql`UPDATE settings SET value=${f.db.sql.json({status:'disconnected',busy:false})} WHERE key=${'native-auth:'+agent.id}`;
  expect((await claimNext(f.db))?.id).toBe(runId);
 });
});
