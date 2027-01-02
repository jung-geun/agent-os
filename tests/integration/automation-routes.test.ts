import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {AutomationService,type AutomationAgent} from '../../apps/control/src/automation.ts';
import {registerAutomationRoutes} from '../../apps/control/src/automation-routes.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';

/** Who calls is chosen per request by a header: the owner, the owner through an agent credential (delegated), or an agent. */
const auth={
 ownerPrincipal:async(headers:Headers)=>who(headers),
 requireOwnerMutation:async(headers:Headers)=>who(headers),
};
const who=(headers:Headers)=>{
 const kind=headers.get('x-who')??'';
 if(kind==='owner')return {kind:'owner' as const,id:'owner'} as never;
 if(kind==='delegated')return {kind:'owner' as const,id:'owner',delegated:true} as never;
 if(kind==='agent')return {kind:'agent' as const,id:'agent',permissions:[],prefixes:[]} as never;
 throw new AppError('unauthorized','login required',401);
};
const agent:AutomationAgent={
 createSession:async()=>({id:'00000000-0000-4000-8000-000000000001'}),getSession:async()=>({}),
 submit:async()=>({runId:'r1'}),completion:async()=>({state:'succeeded',finalText:'ok',errorMessage:null}),
};

let dir='',app:FastifyInstance,service:AutomationService;
const memoryStore=()=>{const map=new Map<string,string>();return {get:async(name:string)=>map.get(name),set:async(name:string,value:string)=>{map.set(name,value);}};};
const call=(method:'GET'|'POST'|'PATCH'|'DELETE',url:string,who:string|null,body?:unknown)=>app.inject({method,url,headers:who?{'x-who':who}:{},...body!==undefined?{payload:body as object}:{}});
const hook={name:'on-fail',trigger:{type:'event',event:'run.finished',filter:[{field:'state',op:'eq',value:'failed'}]},action:{type:'notify',message:'x'}};

beforeEach(async()=>{
 dir=await mkdtemp(join(tmpdir(),'automation-routes-'));
 service=new AutomationService({store:memoryStore(),liveRoot:dir,agent,timers:false});await service.start();
 app=Fastify();
 app.setErrorHandler((error,_request,reply)=>{
  if(error instanceof AppError)return reply.code(error.status).send({code:error.code,message:error.message});
  if(error instanceof ZodError)return reply.code(422).send({code:'invalid_input',message:error.message});
  return reply.code(500).send({message:String(error)});
 });
 registerAutomationRoutes(app,{automations:service,auth});
 await app.ready();
});
afterEach(async()=>{await app.close();await service.close();await rm(dir,{recursive:true,force:true});});

describe('automation routes are owner-only',()=>{
 it('are all classified deny for agent credentials',()=>{
  const routes=agentRoutePolicies.filter(([,url])=>url.startsWith('/api/automations'));
  expect(routes.map(([method,url])=>method+' '+url).sort()).toEqual(['DELETE /api/automations/:id','DELETE /api/automations/:id/deferred','GET /api/automations','GET /api/automations/:id/history','PATCH /api/automations/:id','POST /api/automations','POST /api/automations/:id/run','POST /api/automations/:id/webhook-secret','POST /api/automations/approvals/:id','POST /api/automations/preview']);
  expect(routes.every(([,,policy])=>policy==='deny')).toBe(true);
 });
 it('refuse agents, delegated owner credentials and anonymous callers',async()=>{
  const id='00000000-0000-4000-8000-0000000000aa';
  const requests:[('GET'|'POST'|'PATCH'|'DELETE'),string,unknown?][]=[['GET','/api/automations'],['POST','/api/automations',hook],['POST','/api/automations/preview',{expr:'* * * * *'}],['POST','/api/automations/approvals/a-0123456789abcd',{decision:'approve',hash:'a'.repeat(64)}],['PATCH','/api/automations/'+id,{enabled:false}],['DELETE','/api/automations/'+id],['POST','/api/automations/'+id+'/run'],['POST','/api/automations/'+id+'/webhook-secret'],['GET','/api/automations/'+id+'/history']];
  for(const [method,url,body] of requests){
   expect((await call(method,url,'agent',body)).statusCode,'agent '+method+' '+url).toBe(403);
   expect((await call(method,url,'delegated',body)).statusCode,'delegated '+method+' '+url).toBe(403);
   expect((await call(method,url,null,body)).statusCode,'anonymous '+method+' '+url).toBe(401);
  }
  expect(service.list().items.filter(item=>item.createdBy==='owner')).toHaveLength(0);
 });
 it('lets the owner create, list, change, run, read the history of and delete an automation',async()=>{
  const created=await call('POST','/api/automations','owner',hook);
  expect(created.statusCode).toBe(201);
  const id=created.json().id as string;
  expect(created.headers['cache-control']).toBe('no-store');
  const list=(await call('GET','/api/automations?history=1','owner')).json();
  expect(list.items.some((item:{id:string})=>item.id===id)).toBe(true);expect(list.timezone).toBeTruthy();expect(Array.isArray(list.history)).toBe(true);
  expect((await call('PATCH','/api/automations/'+id,'owner',{enabled:false,notify:{when:'failure'}})).json()).toMatchObject({enabled:false,notify:{when:'failure',target:'dm'}});
  const run=await call('POST','/api/automations/'+id+'/run','owner');
  expect(run.statusCode).toBe(202);expect(run.json().entry).toMatchObject({automationId:id,reason:'manual'});
  await service.idle();
  expect((await call('GET','/api/automations/'+id+'/history','owner')).json().items).toHaveLength(1);
  const preview=await call('POST','/api/automations/preview','owner',{expr:'0 9 * * *',timezone:'Asia/Seoul',count:2});
  expect(preview.json()).toMatchObject({valid:true,timezone:'Asia/Seoul'});expect(preview.json().next).toHaveLength(2);
  expect((await call('DELETE','/api/automations/'+id,'owner')).json()).toEqual({deleted:true});
  expect((await call('GET','/api/automations/'+id+'/history','owner')).statusCode).toBe(404);
 });
 it('rejects invalid automations with 422',async()=>{
  expect((await call('POST','/api/automations','owner',{...hook,trigger:{type:'cron',expr:'99 * * * *',timezone:'UTC'}})).statusCode).toBe(422);
  expect((await call('POST','/api/automations','owner',{name:'x'})).statusCode).toBe(422);
 });
});

describe('agent tools',()=>{
 const tool=(name:string)=>automationTools(service).find(item=>item.name===name)!;
 const run=async(name:string,args:Record<string,unknown>)=>{
  const result=await tool(name).execute('call-1',args,undefined as never,undefined as never);
  return (result.content[0] as {text:string}).text;
 };
 it('keep agent and skill automations off until approved; a notification is on at once and stays free to edit',async()=>{
  const agentText=await run('automation_save',{name:'daily brief',trigger:'cron',cron:'0 9 * * *',timezone:'Asia/Seoul',action:'agent',prompt:'Summarise the day'});
  const skillText=await run('automation_save',{name:'pdf skill',trigger:'event',event:'upgrade.succeeded',action:'skill',skill:'pdf',task:'summarise'});
  expect(agentText).toContain('DISABLED');expect(skillText).toContain('DISABLED');
  const items=service.list().items.filter(item=>item.createdBy==='agent');
  expect(items.map(item=>item.enabled)).toEqual([false,false]);
  expect(items[1]!.action).toMatchObject({type:'skill',skill:'pdf'});
  expect(await run('automation_save',{name:'ping',trigger:'event',event:'run.finished',action:'notify',message:'done'})).toContain('켜짐');
  const ping=service.list().items.find(item=>item.name==='ping')!,origin={sessionId:crypto.randomUUID(),runId:crypto.randomUUID()};
  await service.saveFromAgent(ping.id,{enabled:false},origin);
  expect(await service.saveFromAgent(ping.id,{enabled:true,action:{type:'notify',message:'all done'}},origin)).not.toHaveProperty('request');
  expect(service.get(ping.id)).toMatchObject({enabled:true,action:{message:'all done'}});
  // Turned into something that can change things, it asks.
  expect(await service.saveFromAgent(ping.id,{action:{type:'agent',prompt:'tidy up'}},origin)).toHaveProperty('request');
  expect(service.get(ping.id).action.type).toBe('notify');
 });
 it('force command and webhook automations to stay disabled, and say so',async()=>{
  const command=await run('automation_save',{name:'cmd',enabled:true,trigger:'event',event:'upgrade.succeeded',action:'command',command:'echo hi'});
  const webhook=await run('automation_save',{name:'hook',enabled:true,trigger:'event',event:'upgrade.succeeded',action:'webhook',url:'https://example.com/x'});
  expect(command).toContain('DISABLED');expect(webhook).toContain('DISABLED');
  const items=service.list().items.filter(item=>item.createdBy==='agent');
  expect(items).toHaveLength(2);expect(items.every(item=>!item.enabled)).toBe(true);
  // Switching one on through the tool does not work either; the owner can.
  await run('automation_save',{id:items[0]!.id,enabled:true});
  expect(service.get(items[0]!.id).enabled).toBe(false);
  await call('PATCH','/api/automations/'+items[0]!.id,'owner',{enabled:true});
  expect(service.get(items[0]!.id).enabled).toBe(true);
  // An agent automation that is changed into a command goes off again.
  const plain=await service.create({name:'p',trigger:{type:'event',event:'session.created'},action:{type:'notify',message:'hi'}},'agent');
  await run('automation_save',{id:plain.id,action:'command',command:'echo x'});
  expect(service.get(plain.id)).toMatchObject({enabled:false,action:{type:'command'}});
 });
 it('cannot change automations the owner or the system made',async()=>{
  const builtin=service.list().items.find(item=>item.builtin==='dev-sync')!;
  await expect(run('automation_save',{id:builtin.id,enabled:false})).rejects.toMatchObject({status:403});
  const mine=await service.create(hook,'owner');
  await expect(run('automation_save',{id:mine.id,name:'renamed'})).rejects.toMatchObject({status:403});
  expect(await run('automation_list',{})).toContain(mine.id);
 });
});
