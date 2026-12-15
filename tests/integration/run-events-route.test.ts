import {randomUUID} from 'node:crypto';
import Fastify,{type FastifyInstance} from 'fastify';
import {z} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {AgentService,registerAgentRoutes} from '../../apps/control/src/agents.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,seedAgent,type AgentFixture,type IntegrationFixture} from './fixtures.ts';

interface EventPage {items:Array<{seq:string;type:string}>;nextCursor:string|null}

describe('GET /api/runs/:id/events',()=>{
 let f:IntegrationFixture,agent:AgentFixture,app:FastifyInstance,runId:string;
 beforeEach(async()=>{
  f=await integrationFixture();agent=await seedAgent(f);runId=randomUUID();
  await f.db.sql`INSERT INTO runs(id,session_id,agent_id,root_run_id,principal_id,idempotency_key,payload_hash,input,limits) VALUES(${runId},${agent.sessionId},${agent.id},${runId},${f.owner.id},${randomUUID()},${'0'.repeat(64)},${f.db.sql.json({prompt:'fixture'})},${f.db.sql.json({})})`;
  const emit=(type:string,payload:Record<string,unknown>)=>appendEvent(f.db.sql,{type,payload,runId,agentId:agent.id,sessionId:agent.sessionId});
  await emit('run.state',{state:'queued'});
  for(let index=0;index<150;index++)await emit('message.delta',{text:'d'+index});
  await emit('tool.start',{toolCallId:'t1',name:'bash'});
  await emit('message.final',{text:'done'});
  const auth={ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner} as unknown as AuthService;
  app=Fastify();
  // Same status mapping as the production error handler in main.ts.
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof z.ZodError?422:500).send({error:'rejected'}));
  registerAgentRoutes(app,{agents:new AgentService(f.db,f.config,{} as never),auth});
  await app.ready();
 },60000);
 afterEach(async()=>{await app?.close();await f?.close();},60000);
 const page=async(query:string)=>{const response=await app.inject({url:`/api/runs/${runId}/events?${query}`});expect(response.statusCode).toBe(200);return response.json<EventPage>();};

 it('keeps returning every event type, delta rows included, when no filter is given',async()=>{
  const first=await page('limit=100');
  expect(first.items).toHaveLength(100);expect(first.nextCursor).not.toBeNull();
  expect(first.items.filter(item=>item.type==='message.delta').length).toBe(99);
 });

 it('drops only the excluded type and keeps a cursor that resumes without gaps or repeats',async()=>{
  const seen:string[]=[];let cursor='0',pages=0;
  for(;;){
   const result=await page(`after=${cursor}&limit=2&excludeType=message.delta`);
   seen.push(...result.items.map(item=>item.type));pages++;
   if(!result.nextCursor)break;
   cursor=result.nextCursor;
  }
  expect(seen).toEqual(['run.state','tool.start','message.final']);
  expect(pages).toBe(2);
 });

 it('rejects a malformed excludeType instead of widening or narrowing the query',async()=>{
  for(const bad of ['Message.Delta','message.delta,tool.start',"x'--",'a'.repeat(65)]){
   const response=await app.inject({url:`/api/runs/${runId}/events?excludeType=${encodeURIComponent(bad)}`});
   expect(response.statusCode,bad).toBe(422);
  }
 });
});
