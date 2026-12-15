import Fastify,{type FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {OperatorService,registerOperatorRoutes,maintenanceConfiguration} from '../../apps/control/src/operator.ts';
import {ExternalAgentService,registerExternalAgentRoutes} from '../../apps/control/src/external-agents.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {trustedProxy} from '../../apps/control/src/request-limits.ts';

describe('maintenance observation and external connection configuration',()=>{
 let f:IntegrationFixture,app:FastifyInstance,external:ExternalAgentService;
 beforeEach(async()=>{
  f=await integrationFixture();app=Fastify({trustProxy:trustedProxy});external=new ExternalAgentService(f.store);
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:500).send({error:{code:error instanceof AppError?error.code:'internal_error'}}));
  await registerOperatorRoutes(app,{operator:new OperatorService(f.db),store:f.store});
  // Authentication is scoped to a known fixture owner; this suite verifies maintenance admission, not login/CSRF.
  const auth={ownerPrincipal:async()=>f.owner,requireOwnerMutation:async()=>f.owner} as unknown as AuthService;
  registerExternalAgentRoutes(app,{externalAgents:external,auth});
  app.post('/api/shell/state',async()=>({observed:true}));
  app.post('/api/shell/commands',async()=>({dispatched:true}));
  await app.ready();
 },60000);
 afterEach(async()=>{try{await external?.close();await app?.close();}finally{await f?.close();}},60000);
 it('allows durable connection registration/removal while refusing remote work and desktop commands',async()=>{
  const created=await app.inject({method:'POST',url:'/api/external-agents',payload:{name:'Synthetic external connection',type:'hermes',endpoint:'http://127.0.0.1:8642',token:'synthetic-private-token'}});
  expect(created.statusCode).toBe(200);const id=created.json().id as string;
  expect((await external.list(f.owner)).items.map(item=>item.id)).toEqual([id]);
  expect((await app.inject({method:'POST',url:`/api/external-agents/${id}/sessions/message`,payload:{session:'existing-session',message:'Do not execute',idempotencyKey:randomUUID()}})).statusCode).toBe(503);
  expect((await app.inject({method:'POST',url:'/api/shell/commands',payload:{kind:'open-app',args:{app:'agents'}}})).statusCode).toBe(503);
  expect((await app.inject({method:'POST',url:'/api/shell/state',payload:{}})).statusCode).toBe(200);
  expect((await app.inject({method:'DELETE',url:`/api/external-agents/${id}`,payload:{confirm:created.json().name}})).statusCode).toBe(200);
  expect((await external.list(f.owner)).items).toEqual([]);
 });
 it('does not exempt similar paths, arbitrary actions or non-UUID connection identities',async()=>{
  for(const url of ['/api/external-agents/not-an-id/check',`/api/external-agents/${randomUUID()}/sessions/message`,`/api/external-agents/${randomUUID()}/stop`,'/api/shell/screen/control/extra','/api/shell/state/extra']){
   expect((await app.inject({method:'POST',url,payload:{}})).statusCode).toBe(503);
  }
 });
 it('keeps exact VM lease revocation available without admitting lifecycle or new grants',()=>{
  const root='/api/vm/sandboxes/'+randomUUID(),lease=root+'/leases/'+randomUUID();
  expect(maintenanceConfiguration('DELETE',lease)).toBe(true);
  for(const [method,path] of [['POST',root+'/actions'],['POST',root+'/leases'],['DELETE',root],['DELETE',lease+'/extra'],['DELETE',root+'/leases/not-a-uuid']]){
   expect(maintenanceConfiguration(method!,path!)).toBe(false);
  }
 });
 it('operator routes accept only direct loopback peers without forwarding headers behind the trusted proxy hop',async()=>{
  const authorization='Bearer '+await f.store.get('maintenance-token');
  expect((await app.inject({url:'/api/operator/status',headers:{authorization}})).statusCode).toBe(200);
  for(const [headers,remoteAddress] of [
   [{'x-forwarded-for':'203.0.113.9','x-real-ip':'203.0.113.9'},undefined],[{'x-forwarded-for':'127.0.0.1'},undefined],[{'x-real-ip':'127.0.0.1'},undefined],[{forwarded:'for=127.0.0.1'},undefined],
   [{'x-forwarded-for':'127.0.0.1'},'192.0.2.1'],[{},'192.0.2.1'],[{},'127.0.0.2'],
  ] as Array<[Record<string,string>,string|undefined]>)expect((await app.inject({url:'/api/operator/status',headers:{authorization,...headers},...remoteAddress?{remoteAddress}:{}})).statusCode).toBe(403);
 });
});
