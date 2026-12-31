import Fastify,{type FastifyInstance} from 'fastify';
import {mkdir,mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError,type ModelStreamRequest,type Principal} from '@agent-os/contracts';
import {NativeAgentService,restartStoppedMessage,restartSuspendedMessage} from '../../apps/control/src/native-agent.ts';
import {RestartService,registerRestartRoutes,type RestartAgent} from '../../apps/control/src/agentos-restart.ts';
import {restartCommand,restartUsage,type RestartRequest,type RestartServices,type RestartTarget} from '../../scripts/agentos-cli/restart.ts';
import {main,type CliIo} from '../../scripts/agentos.ts';
import {PrivateStore,type AppConfig} from '../../apps/control/src/config.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/**
 * `agentos restart` (docs/restart.md): a forced restart stops the work in flight, records it, and the restarted Control continues the
 * main runs, their sub-agents and the queued messages. All in a temporary AgentOS home (integrationFixture); no service is started.
 */
describe('forced restart and automatic resume',()=>{
 let f:IntegrationFixture;
 const agents:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{for(const agent of agents.splice(0))await agent.close().catch(()=>undefined);await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},failover:{retries:0}});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const restartOf=(agent:NativeAgentService,spawned:string[][]=[],audits:string[]=[])=>new RestartService({agent,db:f.db,store:f.store,audit:async(type,payload)=>{audits.push(type+':'+String(payload.phase));},spawnRunner:args=>{spawned.push(args);},graceMs:200,settleMs:10_000,pollMs:50});
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const isMain=(request:ModelStreamRequest)=>systemPromptOf(request).startsWith('You are AgentOS Agent');
 const mains=async(sessionId:string)=>(await f.db.sql`SELECT id,state,error_code,error_message,prompt FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at,rowid`).map(row=>({id:String(row.id),state:String(row.state),errorCode:row.error_code===null?null:String(row.error_code),errorMessage:row.error_message===null?null:String(row.error_message),prompt:String(row.prompt)}));
 const subRuns=async(sessionId:string)=>(await f.db.sql`SELECT r.id,r.state,r.parent_run_id,r.session_id FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.parent_session_id=${sessionId} ORDER BY r.created_at,r.rowid`).map(row=>({id:String(row.id),state:String(row.state),parentRunId:row.parent_run_id===null?null:String(row.parent_run_id),sessionId:String(row.session_id)}));
 const draining=(agent:NativeAgentService)=>(agent as unknown as {draining:boolean}).draining;
 /** Main: spawns two sub-agents, then waits for both; sub-agents hold their model request until the restart cuts them off. */
 const working=(never:Promise<void>)=>(request:ModelStreamRequest):Turn=>{
  if(!isMain(request))return {hold:never,text:'never'};
  const spawned=toolResults(request).filter(item=>item.name==='spawn_agent');
  if(!spawned.length)return {tools:[{name:'spawn_agent',args:{role:'task',task:'하위 작업 A'}},{name:'spawn_agent',args:{role:'task',task:'하위 작업 B'}}]};
  return {tools:[{name:'wait_agent',args:{runIds:spawned.map(item=>/agent ([0-9a-f-]{36})/.exec(item.text)![1]!),timeoutMs:600000}}]};
 };

 it('tarsus-restart: bounds the hold duration before changing admission',async()=>{
  const agent=await make(scriptedModel(()=>({text:'done'})));
  for(const ttl of [0,-1,1.5,NaN,Infinity,3_630_001]){
   await expect(agent.pause('bounded-hold',ttl)).rejects.toMatchObject({code:'invalid_input'});
   expect(agent.isWaitingForRestart('bounded-hold')).toBe(false);
  }
  await agent.pause('bounded-hold',3_630_000);
  expect(agent.isWaitingForRestart('bounded-hold')).toBe(true);
  await agent.cancelDrain('bounded-hold');
  expect(agent.isWaitingForRestart('bounded-hold')).toBe(false);
 });

 it('tarsus-quiet: a restarted continuation preserves NO_REPLY as an explicit quiet completion',async()=>{
  const before=scriptedModel(()=>({hold:new Promise<void>(()=>{}),text:'never'})),first=await make(before);
  const session=await first.createSession({title:'tarsus-quiet restart'});
  await first.submit(session.id,{message:'기다려 줘',idempotencyKey:'tarsus-quiet-restart'});
  await until(()=>before.requests.length>0,'first request');
  await restartOf(first).prepare({action:'prepare',id:'tarsus-quiet',mode:'force',resume:true,reason:'test',source:'cli'});
  await first.close();agents.splice(0);
  const after=scriptedModel(()=>({text:'NO_REPLY'})),second=await make(after);
  const [resumed]=await second.resumeAfterRestart('restart');
  expect(resumed).toBeDefined();
  expect(await second.completion(resumed!.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',quiet:true,finalText:''});
  const detail=await second.detail(session.id);
  expect(detail.runs.find(run=>run.id===resumed!.runId)).toMatchObject({quiet:true,wake:{kind:'restart'}});
  expect(detail.events.find(event=>event.runId===resumed!.runId&&event.type==='run.finished')?.payload.quiet).toBe(true);
 },60000);

 it('stops a main run with two sub-agents and a queued message, then continues all of them after the restart',async()=>{
  const before=scriptedModel(working(new Promise<void>(()=>{}))),first=await make(before);
  const session=await first.createSession({title:'긴 작업'});
  const {runId}=await first.submit(session.id,{message:'두 하위 에이전트로 조사해 줘',idempotencyKey:'k1'});
  await until(()=>before.requests.filter(request=>!isMain(request)).length===2,'two sub-agents asking the model');
  const audits:string[]=[];
  const preparing=restartOf(first,[],audits).prepare({action:'prepare',id:'r-1111',mode:'force',resume:true,reason:'테스트 재시작',source:'cli'});
  await until(()=>draining(first),'drain');
  // A message sent while AgentOS restarts waits for the continuation.
  const queued=await first.submit(session.id,{message:'끝나면 요약도 해 줘',idempotencyKey:'k2'});
  const prepared=await preparing;
  expect(prepared).toMatchObject({id:'r-1111',suspended:1,children:2,queued:1});
  expect(audits).toEqual(['agentos.restart:prepared']);
  expect(await mains(session.id)).toEqual([expect.objectContaining({id:runId,state:'interrupted',errorCode:'upgrade_suspended',errorMessage:restartSuspendedMessage}),expect.objectContaining({id:queued.runId,state:'queued'})]);
  const stoppedChildren=await subRuns(session.id);
  expect(stoppedChildren).toHaveLength(2);
  // Never cancelled, whichever of parent and child settles first: that would keep it from continuing.
  expect(stoppedChildren.map(child=>child.state)).toEqual(['interrupted','interrupted']);
  expect(JSON.parse((await f.store.get('last-restart.json'))!)).toMatchObject({id:'r-1111',state:'prepared',suspended:1,children:2,queued:1});
  await first.close();agents.splice(0);

  // The restarted Control: nothing starts before the stopped work is continued.
  const after=scriptedModel(request=>isMain(request)?{text:userTexts(request).at(-1)?.startsWith('끝나면')?'요약 끝':'이어서 끝냈습니다'}:{text:'하위 작업 이어서 끝'});
  const second=await make(after);
  expect(second.pendingUpgrade()).toEqual({upgradeId:'r-1111',kind:'restart'});
  const resumed=await second.resumeAfterRestart('restart');
  expect(resumed).toHaveLength(1);
  expect(resumed[0]!.notice).toContain('하위 에이전트 2개도 이어서 실행');
  await until(async()=>(await mains(session.id)).every(run=>run.state!=='queued'&&run.state!=='running'),'continuation and queued message');
  await until(async()=>(await subRuns(session.id)).every(run=>run.state!=='running'),'resumed sub-agents');
  const list=await mains(session.id);
  // The stopped run, its continuation (first), then the message that waited.
  expect(list.map(run=>run.state)).toEqual(['interrupted','succeeded','succeeded']);
  const continuation=list[1]!;
  expect(continuation.prompt).toMatch(/^\[AgentOS\] 강제 재시작\(사유: 테스트 재시작\)으로 AgentOS가 다시 시작되어/);
  expect(continuation.prompt).toContain('멈춘 하위 에이전트 2개');
  expect(continuation.prompt).toContain('[AgentOS] 하위 에이전트 2개를 이어서 실행했습니다.');
  // (A sub-agent may have ended already: its notice then follows in the same request.)
  expect(userTexts(after.requests.find(isMain)!).some(text=>text.includes('[AgentOS] 하위 에이전트 2개를 이어서 실행했습니다.'))).toBe(true);
  expect(list[2]!.id).toBe(queued.runId);
  // Each sub-agent continued in its own sub-session, as a child of the continuation (wait_agent / list_agents reach it).
  const children=await subRuns(session.id);
  expect(children).toHaveLength(4);
  const continued=children.slice(2);
  expect(new Set(continued.map(run=>run.sessionId))).toEqual(new Set(stoppedChildren.map(run=>run.sessionId)));
  for(const child of continued)expect(child).toMatchObject({state:'succeeded',parentRunId:continuation.id});
  expect(after.requests.filter(request=>!isMain(request)).every(request=>userTexts(request).at(-1)?.includes('AgentOS 강제 재시작 뒤 자동으로 이어서 실행합니다'))).toBe(true);
  // Consumed once.
  expect(await second.resumeAfterRestart('restart')).toEqual([]);
 },90000);

 it('--no-resume ends the stopped work like a plain restart and continues nothing',async()=>{
  const before=scriptedModel(working(new Promise<void>(()=>{}))),first=await make(before);
  const session=await first.createSession({title:'x'});
  await first.submit(session.id,{message:'작업',idempotencyKey:'n1'});
  await until(()=>before.requests.filter(request=>!isMain(request)).length===2,'sub-agents');
  expect(await restartOf(first).prepare({action:'prepare',id:'r-2222',resume:false})).toMatchObject({suspended:0,children:0});
  await first.close();agents.splice(0);
  const after=scriptedModel(()=>({text:'unused'})),second=await make(after);
  expect(second.pendingUpgrade()).toBeNull();
  expect(await second.resumeAfterRestart('restart')).toEqual([]);
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(after.requests).toHaveLength(0);
  expect(await mains(session.id)).toEqual([expect.objectContaining({state:'interrupted',errorCode:'restart_interrupted',errorMessage:restartStoppedMessage})]);
 },60000);

 it('--graceful waits for running work to finish before it records anything',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel(()=>({hold:gate,text:'끝까지 끝냈습니다'})),agent=await make(model);
  const session=await agent.createSession({title:'g'});
  const {runId}=await agent.submit(session.id,{message:'작업',idempotencyKey:'g1'});
  await until(()=>model.requests.length>0,'request');
  let done=false;
  const preparing=restartOf(agent).prepare({action:'prepare',id:'r-3333',mode:'graceful',waitMs:20_000}).then(value=>{done=true;return value;});
  await new Promise(resolve=>setTimeout(resolve,400));
  expect(done).toBe(false);
  expect((await mains(session.id))[0]).toMatchObject({id:runId,state:'running'});
  release();
  expect(await preparing).toMatchObject({suspended:0});
  expect((await mains(session.id))[0]).toMatchObject({id:runId,state:'succeeded'});
 },60000);

 it('keeps the records of every generation of one restart together',async()=>{
  const agent=await make(scriptedModel(()=>({text:'x'})));
  await f.store.set('native-agent-resume.json',JSON.stringify({upgradeId:'r-4444',kind:'restart',at:'2026-12-18T00:00:00.000Z',runs:[{runId:'old-run',sessionId:'old-session',startedAt:null,children:[]}],queued:['old-queued']}));
  await agent.drainForRestart({upgradeId:'r-4444',kind:'restart'},{graceMs:10,settleMs:10});
  const merged=JSON.parse((await f.store.get('native-agent-resume.json'))!);
  expect(merged.runs.map((run:{runId:string})=>run.runId)).toEqual(['old-run']);
  expect(merged.queued).toEqual(['old-queued']);
  // A different owner cannot overwrite a prepared restart; after cancelling it, a new one can proceed.
  await expect(agent.drainForRestart({upgradeId:'r-5555',kind:'restart'},{graceMs:10,settleMs:10})).rejects.toMatchObject({status:409});
  await agent.cancelDrain('r-4444');
  await agent.drainForRestart({upgradeId:'r-5555',kind:'restart'},{graceMs:10,settleMs:10});
  expect(JSON.parse((await f.store.get('native-agent-resume.json'))!)).toMatchObject({upgradeId:'r-5555',runs:[],queued:[]});
 },60000);

 it('/restart: only the owner and channel managers, explains first, starts the detached restart on confirm',async()=>{
  const agent=await make(scriptedModel(()=>({text:'x'}))),spawned:string[][]=[],restart=restartOf(agent,spawned);
  expect(await restart.command({args:'confirm',requester:null})).toContain('소유자(웹 콘솔)와 채널 관리자만');
  expect(await restart.command({args:'confirm',requester:{kind:'discord',userId:'1',manager:false}})).toContain('관리자만');
  expect(await restart.command({args:'confirm',requester:{kind:'automation',id:'cron'}})).toContain('관리자만');
  expect(spawned).toEqual([]);
  const preview=await restart.command({args:'',requester:{kind:'owner'}});
  expect(preview).toContain('/restart confirm');
  expect(preview).toContain('진행 중 메인 작업 0개');
  expect(spawned).toEqual([]);
  expect(await restart.command({args:'now',requester:{kind:'owner'}})).toContain('알 수 없는 인수');
  expect(await restart.command({args:'confirm no-resume',requester:{kind:'telegram',userId:'9',manager:true}})).toContain('AgentOS를 다시 시작합니다');
  expect(spawned).toHaveLength(1);
  expect(spawned[0]).toEqual(expect.arrayContaining(['restart','--yes','--source','chat','--no-resume']));
  expect(spawned[0]![spawned[0]!.indexOf('--by')+1]).toContain('Telegram 사용자 9');
  // One restart at a time.
  expect(await restart.command({args:'confirm',requester:{kind:'owner'}})).toContain('이미 다시 시작하는 중');
  // The command reaches the hook from a conversation without the model.
  agent.restartCommand=async input=>'hook:'+input.args;
  const session=await agent.createSession({title:'c'});
  const accepted=await agent.submit(session.id,{message:'/restart confirm',idempotencyKey:'c1'});
  expect((await agent.completion(accepted.runId,AbortSignal.timeout(10_000))).finalText).toBe('hook:confirm');
 },60000);

 describe('routes',()=>{
  let app:FastifyInstance,agent:NativeAgentService,spawned:string[][];
  const CSRF={'x-agent-os-csrf':'t'};
  beforeEach(async()=>{
   agent=await make(scriptedModel(()=>({text:'x'})));spawned=[];
   app=Fastify();
   app.setErrorHandler((error,_request,reply)=>{if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});if(error instanceof Error&&error.name==='ZodError')return reply.code(422).send({error:{code:'invalid_input'}});throw error;});
   const read=async(headers:Headers):Promise<Principal>=>headers.get('x-test-agent')?{...f.owner,delegated:true}:f.owner;
   const write=async(headers:Headers)=>{if(!headers.get('x-agent-os-csrf'))throw new AppError('forbidden','CSRF',403);return read(headers);};
   registerRestartRoutes(app,{restart:restartOf(agent,spawned),auth:{ownerPrincipal:read,requireOwnerMutation:write} as never,store:f.store});
   await f.store.set('maintenance-token','m-token');
  });
  afterEach(async()=>{await app.close();});

  it('web: the owner sees the work and starts a restart; agents and missing CSRF are refused',async()=>{
   const view=await app.inject({method:'GET',url:'/api/agentos/restart'});
   expect(view.statusCode).toBe(200);
   expect(view.json()).toMatchObject({work:{running:0,children:0,queued:0},last:null,busy:false});
   expect((await app.inject({method:'GET',url:'/api/agentos/restart',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/agentos/restart',payload:{}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/agentos/restart',headers:{...CSRF,'x-test-agent':'1'},payload:{}})).statusCode).toBe(403);
   expect(spawned).toEqual([]);
   const started=await app.inject({method:'POST',url:'/api/agentos/restart',headers:CSRF,payload:{resume:true}});
   expect(started.statusCode).toBe(202);
   expect(spawned).toHaveLength(1);
   expect(spawned[0]).toEqual(expect.arrayContaining(['restart','--yes','--source','web']));
   expect(spawned[0]).not.toContain('--no-resume');
   expect((await app.inject({method:'GET',url:'/api/agentos/restart'})).json()).toMatchObject({busy:true,last:{state:'requested',source:'web',by:'웹 콘솔 소유자'}});
   expect((await app.inject({method:'POST',url:'/api/agentos/restart',headers:CSRF,payload:{}})).statusCode).toBe(409);
  });
  it('operator: only with the maintenance token; prepare records and cancel undoes it',async()=>{
   expect((await app.inject({method:'POST',url:'/api/operator/restart',payload:{action:'prepare',id:'r-6'}})).statusCode).toBe(403);
   expect((await app.inject({method:'POST',url:'/api/operator/restart',headers:{authorization:'Bearer wrong'},payload:{action:'prepare',id:'r-6'}})).statusCode).toBe(403);
   const prepared=await app.inject({method:'POST',url:'/api/operator/restart',headers:{authorization:'Bearer m-token'},payload:{action:'prepare',id:'r-6',reason:'점검'}});
   expect(prepared.statusCode).toBe(200);
   expect(prepared.json()).toMatchObject({id:'r-6',suspended:0,resume:true});
   expect(draining(agent)).toBe(true);
   const cancelled=await app.inject({method:'POST',url:'/api/operator/restart',headers:{authorization:'Bearer m-token'},payload:{action:'cancel',id:'r-6'}});
   expect(cancelled.json()).toEqual({id:'r-6',state:'cancelled'});
   expect(draining(agent)).toBe(false);
   expect(JSON.parse((await f.store.get('last-restart.json'))!)).toMatchObject({id:'r-6',state:'cancelled',reason:'점검'});
  });
 });
});

describe('agentos restart (CLI orchestration)',()=>{
 let dir:string,config:AppConfig;
 beforeEach(async()=>{dir=await mkdtemp(join(tmpdir(),'agentos-restart-'));config={home:dir,privateDir:join(dir,'private'),controlPort:4999,origin:'http://127.0.0.1:4999'} as AppConfig;});
 afterEach(async()=>{await rm(dir,{recursive:true,force:true});});
 const request=(extra:Partial<RestartRequest>={}):RestartRequest=>({graceful:false,resume:true,yes:true,json:false,stopActive:false,source:'cli',waitSeconds:300,...extra});
 const io=()=>{const out:string[]=[],err:string[]=[];return {out,err,io:{out:(text:string)=>{out.push(text);},err:(text:string)=>{err.push(text);},tty:false} as CliIo};};
 const fakeServices=(calls:string[],options:{downFails?:boolean;upFails?:boolean;control?:boolean}={}):RestartServices=>{
  let up=options.control??true;
  return {
   inspectService:async(_config,name)=>name==='control'&&up?{pid:42}:undefined,
   down:async(_config,stopActive,reason)=>{calls.push('down:'+stopActive+':'+reason);if(options.downFails)throw new Error('Owned operations are not quiescent');up=false;},
   up:async()=>{calls.push('up');if(options.upFails)throw new Error('Owned supervisor/control readiness timed out');up=true;},
   operator:async(_config,action)=>{calls.push('operator:'+action);return {accepting:true,active_runs:[]};},
   ownedWorkQuiescent:()=>true,activeWorkSummary:()=>'',
  };
 };
 const targets=async():Promise<RestartTarget[]>=>[{port:5101,label:'이전 세대 g-old'},{port:5102,label:'활성 세대 g-new'}];
 const prepareFake=(calls:string[])=>async(target:RestartTarget,body:Record<string,unknown>)=>{calls.push('prepare:'+target.port+':'+String(body.action)+':'+String(body.mode??'')+':'+String(body.resume??'')+(body.waitMs!=null?':'+String(body.waitMs):''));return {id:String(body.id),resume:body.resume!==false,suspended:target.port===5102?1:0,children:target.port===5102?2:0,queued:1,text:''};};

 it('force: prepares every generation (draining first), stops everything without waiting, restarts the service manager, starts',async()=>{
  const calls:string[]=[],{io:cli,out}=io();
  const code=await restartCommand(request({reason:'테스트'}),{config,root:dir,io:cli,services:fakeServices(calls),targets,prepare:prepareFake(calls),serviceManager:async()=>{calls.push('launchd');return 'launchd';},sleep:async()=>{}});
  expect(code).toBe(0);
  expect(calls).toEqual(['prepare:5101:prepare:force:true','prepare:5102:prepare:force:true','down:true:restart','launchd','up']);
  expect(out.join('\n')).toMatch(/저장한 작업: 메인 1개 · 하위 에이전트 2개 · 대기 메시지 1개/);
  expect(out.at(-1)).toMatch(/^✅ AgentOS를 다시 시작했습니다 \([\d.]+초\)\. 멈춘 작업은 지금 이어서 실행합니다/);
  expect(JSON.parse(await readFile(join(config.privateDir,'last-restart.json'),'utf8'))).toMatchObject({state:'done',source:'cli',reason:'테스트',mode:'force',resume:true,suspended:1,children:2});
 });
 it('--graceful waits (stopActive off, waitMs passed) and --no-resume asks for nothing to continue',async()=>{
  const calls:string[]=[];
  expect(await restartCommand(request({graceful:true,waitSeconds:60}),{config,root:dir,io:io().io,services:fakeServices(calls),targets,prepare:prepareFake(calls),serviceManager:async()=>null})).toBe(0);
  expect(calls).toEqual(['prepare:5101:prepare:graceful:true:60000','prepare:5102:prepare:graceful:true:60000','down:false:restart','up']);
  const more:string[]=[],{io:cli,out}=io();
  expect(await restartCommand(request({resume:false,json:true}),{config,root:dir,io:cli,services:fakeServices(more),targets,prepare:prepareFake(more),serviceManager:async()=>null})).toBe(0);
  expect(more.slice(0,2)).toEqual(['prepare:5101:prepare:force:false','prepare:5102:prepare:force:false']);
  expect(JSON.parse(out.join('\n'))).toMatchObject({state:'done',resume:false,mode:'force'});
 });
 it('a failed stop with Control still running continues the prepared work at once; a failed start says how to recover',async()=>{
  const calls:string[]=[],{io:cli,err}=io();
  expect(await restartCommand(request(),{config,root:dir,io:cli,services:fakeServices(calls,{downFails:true}),targets,prepare:prepareFake(calls),serviceManager:async()=>null})).toBe(1);
  expect(calls).toEqual(['prepare:5101:prepare:force:true','prepare:5102:prepare:force:true','down:true:restart','prepare:5101:cancel::','prepare:5102:cancel::','operator:resume']);
  expect(err.join('\n')).toMatch(/다시 시작 실패 \(정지.*\n.*복구: 서비스는 그대로 실행 중/);
  const later:string[]=[],{io:second,err:errors}=io();
  expect(await restartCommand(request(),{config,root:dir,io:second,services:fakeServices(later,{upFails:true}),targets,prepare:prepareFake(later),serviceManager:async()=>null})).toBe(1);
  expect(errors.join('\n')).toContain('agentos up');
  expect(JSON.parse(await readFile(join(config.privateDir,'last-restart.json'),'utf8'))).toMatchObject({state:'failed',error:expect.stringContaining('시작: Owned supervisor/control readiness timed out')});
 });
 it('without a running Control it only brings the services up again; a prepare failure is a warning',async()=>{
  const calls:string[]=[];
  expect(await restartCommand(request(),{config,root:dir,io:io().io,services:fakeServices(calls,{control:false}),targets,prepare:prepareFake(calls),serviceManager:async()=>null})).toBe(0);
  expect(calls).toEqual(['down:true:restart','up']);
  const more:string[]=[],{io:cli,out}=io();
  expect(await restartCommand(request(),{config,root:dir,io:cli,services:fakeServices(more),targets:async()=>[{port:5102,label:'Control'}],prepare:async()=>{throw new Error('이 Control은 재시작 준비를 지원하지 않습니다(이전 버전)');},serviceManager:async()=>null})).toBe(0);
  expect(out.join('\n')).toContain('⚠️ 작업 기록 실패 (Control: 이 Control은 재시작 준비를 지원하지 않습니다');
  expect(more).toEqual(['down:true:restart','up']);
 });
 it('asks before restarting in a terminal and has its own --help',async()=>{
  const calls:string[]=[],{io:base,out}=io();
  const cli={...base,tty:true,ask:async()=>'n'};
  expect(await restartCommand(request({yes:false}),{config,root:dir,io:cli,services:fakeServices(calls),targets,prepare:prepareFake(calls),serviceManager:async()=>null,work:async()=>({running:1,children:2,queued:1})})).toBe(1);
  expect(calls).toEqual([]);
  expect(out.join('\n')).toContain('진행 중 메인 작업 1개 · 하위 에이전트 2개 · 대기 메시지 1개');
  const help=io();
  expect(await main(['restart','--help'],{...help.io,styled:false,colour:false,width:100})).toBe(0);
  expect(help.out.join('\n')).toBe(restartUsage);
  expect(restartUsage).toContain('--graceful');
  expect(new PrivateStore(config.privateDir)).toBeTruthy();
 });
});
