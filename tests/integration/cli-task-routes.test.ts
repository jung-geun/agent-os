import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {CliTasks} from '@agent-os/contracts/cli-models';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {readTasks,registerCliTaskRoutes} from '../../apps/control/src/cli-task-routes.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel} from './native-model.ts';

/** GET /api/cli/tasks (cli-task-routes.ts): sub-agents and background jobs for ← ← of the agent TUI, and the `/model` its Ctrl+P sends. */
const hidden=['ghp','A1b2C3d4E5'.repeat(4).slice(0,36)].join('_');
describe('GET /api/cli/tasks',()=>{
 let f:IntegrationFixture,agent:NativeAgentService;
 beforeEach(async()=>{
  f=await integrationFixture();
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  const specs=[nativeSpec,{...nativeSpec,id:'vendor/big',name:'Vendor Big'},{...nativeSpec,id:'other/big',name:'Other Big'}];
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:scriptedModel(()=>({text:'끝'}),specs).api,store:f.store,audit:async()=>{}});
  await agent.start();
 },60000);
 afterEach(async()=>{await agent?.close();await f?.close();},60000);
 const ago=(hours:number)=>new Date(Date.now()-hours*3600_000).toISOString();
 const run=async(sessionId:string,over:{state:string;parent?:string;role?:string;finished?:string;created?:string;error?:string})=>{
  const id=randomUUID(),hash=createHash('sha256').update(id).digest('hex'),created=over.created??ago(1);
  await f.db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,error_message,model,created_at,started_at,finished_at) VALUES(${id},${sessionId},${over.parent??null},${over.role??(over.parent?'task':'main')},${'PROMPT-TEXT'},${hash},${over.state},${over.error??null},${'m1'},${created},${created},${over.finished??null})`;
  return id;
 };
 const child=async(parent:string,title:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;return id;};
 const job=async(sessionId:string,runId:string,payload:Record<string,unknown>)=>{await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${sessionId},${runId},'run.job',${JSON.stringify(payload)})`;};

 it('lists the newest run of each sub-agent and the last state of each job, without prompts, output or secrets',async()=>{
  const one=(await agent.createSession({title:'첫 대화'})).id,two=(await agent.createSession({title:'둘째 대화'})).id;
  const mainOne=await run(one,{state:'running'}),mainTwo=await run(two,{state:'succeeded',finished:ago(0.2)});
  const a=await child(one,'조사 '+hidden),b=await child(two,'고치기'),old=await child(two,'오래된 일');
  await run(a,{state:'failed',parent:mainOne,created:ago(3),finished:ago(2)});
  const again=await run(a,{state:'running',parent:mainOne,role:'coding'});
  await run(b,{state:'failed',parent:mainTwo,finished:ago(0.5),error:'실패 '+hidden});
  await run(old,{state:'succeeded',parent:mainTwo,created:ago(60),finished:ago(50)});
  await job(one,mainOne,{jobId:'j1',tool:'exec',label:'pnpm test\n--run',state:'running'});
  await job(one,mainOne,{jobId:'j2',tool:'exec',label:'ls',state:'running'});
  await job(one,mainOne,{jobId:'j2',tool:'exec',label:'ls',state:'succeeded',summary:'OUTPUT-BODY'});
  await job(one,mainOne,{jobId:'j3',tool:'wait_agent',label:'기다림',state:'running'});
  await job(two,mainTwo,{jobId:'j1',tool:'exec',label:'sleep 9',state:'running'});            // its run is over and nothing holds it
  const text=JSON.stringify(await readTasks({agent},one)),{items}=CliTasks.parse(JSON.parse(text));
  expect(text).not.toMatch(/PROMPT-TEXT|OUTPUT-BODY/);expect(text).not.toContain(hidden);
  const agents=items.filter(item=>item.kind==='agent'),jobs=items.filter(item=>item.kind==='job');
  expect(agents).toHaveLength(2);
  expect(agents[0]).toMatchObject({state:'running',runId:again,childSessionId:a,sessionId:one,sessionTitle:'첫 대화',model:'m1',finishedAt:null,detail:'코딩 에이전트'});
  expect(agents[1]).toMatchObject({state:'failed',childSessionId:b,sessionId:two});
  expect(jobs.map(item=>[item.title,item.state,item.sessionId===one])).toEqual([['pnpm test --run','running',true],['ls','succeeded',true],['sleep 9','failed',false]]);
  expect(jobs[2]!.detail).toContain('끝난 기록이 없습니다');expect(jobs.every(item=>item.runId===null)).toBe(true);
  // Working ones first; among the ended ones the open conversation's lead, whichever is open.
  expect(items.map(item=>item.state==='running')).toEqual([true,true,false,false,false]);
  expect(items[2]!.sessionId).toBe(one);
  expect((await readTasks({agent},two)).items[2]!.sessionId).toBe(two);
 });
 it('checks the CLI token before reading, refuses a bad session id and is denied to agents',async()=>{
  const app=Fastify();let allowed=false;
  app.setErrorHandler((error,_request,reply)=>reply.code(error instanceof AppError?error.status:422).send({}));
  registerCliTaskRoutes(app,{agent,local:()=>{if(!allowed)throw new AppError('unauthorized','no',401);}});
  try{
   expect((await app.inject('/api/cli/tasks')).statusCode).toBe(401);
   allowed=true;
   expect((await app.inject('/api/cli/tasks')).json()).toEqual({items:[]});
   expect((await app.inject('/api/cli/tasks?session=x')).statusCode).toBe(422);
  }finally{await app.close();}
  expect(agentRoutePolicy('GET','/api/cli/tasks')).toBe('deny');
 });
 it('`/model <connection id>/<model>` chooses exactly that model, also when its id has a slash',async()=>{
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  const session=(await agent.createSession({})).id;
  await agent.sideCommand({message:'/model '+connectionId+'/vendor/big',sessionId:session});
  expect(await agent.getSession(session)).toMatchObject({connectionId,model:'vendor/big'});
  await agent.sideCommand({message:'/model '+connectionId+'/'+nativeSpec.id,sessionId:session});
  expect(await agent.getSession(session)).toMatchObject({connectionId,model:nativeSpec.id});
 });
});
