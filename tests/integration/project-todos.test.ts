import Fastify,{type FastifyInstance} from 'fastify';
import {randomUUID} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeDirectRequester} from '@agent-os/contracts/native-agent';
import {ProjectTodoList,projectTodoLimits} from '@agent-os/contracts/project-todos';
import {Database} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects,projectTodoTool} from '../../apps/control/src/project-tools.ts';
import {registerProjectRoutes} from '../../apps/control/src/projects-routes.ts';
import {writeProjectSettings} from '../../apps/control/src/project-setting-rows.ts';
import {agentRoutePolicies} from '../../apps/control/src/agent-route-policy.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import type {TodoActorContext} from '../../apps/control/src/project-todos.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Project TODOs (migration 0046, project-todos.ts): a board every conversation of a project shares, apart from a run's own todo list
 * (todo_write, the session TODO). Real SQLite, real NativeAgentService runs with a scripted model: one worker proposes an item, another
 * lists, claims and finishes it, and the orchestrator is told; claims are atomic; conversations outside the project are refused; the
 * owner's web routes; the orchestrator is woken per projects.todoWake; the migration keeps an older Control working.
 */
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name});
const sonnet=spec('claude-sonnet-4-5','Claude Sonnet 4.5'),opus=spec('claude-opus-4-5','Claude Opus 4.5'),haiku=spec('claude-haiku-4-5','Claude Haiku 4.5');
const isProjectRun=(request:ModelStreamRequest)=>systemPromptOf(request).includes('task orchestrator of project');
const isChild=(request:ModelStreamRequest)=>/(coding|task) agent started by AgentOS/.test(systemPromptOf(request));
const owner:NativeDirectRequester={kind:'owner'};
/** A request whose tool_search result says this (what a run could load). */
const searched=(requests:readonly ModelStreamRequest[],pattern:RegExp)=>requests.find(request=>toolResults(request).some(result=>result.name==='tool_search'&&pattern.test(result.text)));

describe('project TODO migration (0046_project_todos.sql)',()=>{
 it('is additive: an older database keeps its projects, gets the board, and the older code\'s queries still work',async()=>{
  const all=join(import.meta.dirname,'../../packages/db/migrations');
  const text=await readFile(join(all,'0046_project_todos.sql'),'utf8');
  expect(text.split('\n')[0]).toBe('-- aos:compat expand');
  expect(classifyMigration('0046_project_todos.sql',text)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const dir=await mkdtemp(join(tmpdir(),'aos-todos-migrate-')),older=join(dir,'older');
  await mkdir(older);
  for(const name of (await readdir(all)).filter(name=>name.endsWith('.sql')&&name<'0046'))await copyFile(join(all,name),join(older,name));
  const db=new Database(join(dir,'m.db'));
  try{
   await db.migrate(older);
   const session='10000000-0000-4000-8000-000000000001',project='10000000-0000-4000-8000-000000000002';
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session},'p','console')`;
   await db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${project},'old-one','Old','/tmp','proj-old-one',${session})`;
   await db.migrate();await db.migrate();
   expect((await db.sql`SELECT name FROM aos_migrations WHERE name='0046_project_todos.sql'`).length).toBe(1);
   expect(await db.sql`SELECT count(*) AS n FROM project_todos`).toEqual([{n:0}]);
   // What an older generation reads and writes is untouched.
   expect((await db.sql`SELECT p.*,s.connection_id FROM projects p JOIN native_sessions s ON s.id=p.session_id`)[0]).toMatchObject({slug:'old-one',state:'active'});
   await db.sql`UPDATE projects SET status_md='x' WHERE id=${project}`;
   // The board's constraints hold: states, numbers unique per project.
   const row=(number:number,state='open')=>db.sql`INSERT INTO project_todos(id,project_id,number,title,state,proposed_by) VALUES(${randomUUID()},${project},${number},'t',${state},${JSON.stringify({kind:'owner',label:'소유자'})})`;
   await row(1);
   await expect(row(1)).rejects.toThrow();
   await expect(row(2,'bogus')).rejects.toThrow();
   expect(db.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  }finally{await db.close();await rm(dir,{recursive:true,force:true});}
 });
});

describe('project TODOs',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService,projects:ProjectService,model:ReturnType<typeof scriptedModel>;
 let handler:(request:ModelStreamRequest)=>Turn;
 beforeEach(async()=>{
  f=await integrationFixture();
  workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'app'),{recursive:true});
  handler=()=>({text:'ok'});
  model=scriptedModel(request=>handler(request),[sonnet,opus,haiku]);
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},projectWakeMs:200});
  await service.start();
  projects=new ProjectService({db:f.db,agent:service,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  installProjects(service,projects);
  await service.updateConfig({enabled:true,connectionId,model:sonnet.id,restrictToWorkspace:false});
 },60000);
 afterEach(async()=>{projects?.close();await service?.close();await f?.close();},60000);
 const until=async(check:()=>Promise<boolean>|boolean,ms=20_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out');};
 const create=(slug:string)=>projects.create({name:'Project '+slug,slug,workDir:join(workspace,'app')},{requester:{kind:'owner'},role:'owner'});
 let handCount=0;
 const hand=async(slug:string,message:string)=>(await projects.assign(slug,{message},{sessionId:(await service.createSession({title:'메인 대화'})).id,runId:'00000000-0000-4000-8000-'+String(++handCount).padStart(12,'0'),on:owner})).accepted;
 /** A worker's conversation of the project (a sub-session of its orchestrator's), as spawn_agent makes it. */
 const worker=async(projectSession:string,title:string)=>{const id=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${projectSession})`;return id;};
 const agentOf=async(sessionId:string):Promise<TodoActorContext>=>{const member=(await projects.todos.membership(sessionId))!;return {actor:{kind:member.kind,sessionId,runId:randomUUID(),label:member.label},requester:{kind:'owner'}};};
 const agentRuns=async(sessionId:string)=>f.db.sql`SELECT id,state,prompt FROM native_runs WHERE session_id=${sessionId} AND role='main' AND (idempotency_key IS NULL OR idempotency_key NOT LIKE 'notice:%') ORDER BY created_at,rowid`;
 const notices=async(sessionId:string)=>f.db.sql`SELECT final_text FROM native_runs WHERE session_id=${sessionId} AND idempotency_key LIKE 'notice:project-todo:%' ORDER BY created_at,rowid`;

 it('lets one worker propose an item that another lists, claims and finishes, tells the orchestrator, and leaves the session TODO as it was',async()=>{
  const project=await create('shared-board');
  const orchestrator:ModelStreamRequest[]=[],workerRequests=new Map<string,ModelStreamRequest[]>();
  handler=request=>{
   if(isChild(request)){
    const task=userTexts(request)[0]??'',which=task.includes('작업 A')?'A':'B',results=toolResults(request);
    workerRequests.set(which,[...workerRequests.get(which)??[],request]);
    if(which==='A')return results.length?{text:'A 끝'}:{tools:[{name:'project_todo',args:{action:'add',title:'빌드 로그 정리',detail:'오래된 로그를 지우고 요약을 남기기',priority:'high'}}]};
    const steps=[{name:'project_todo',args:{action:'list'}},{name:'project_todo',args:{action:'claim',id:'#1'}},{name:'project_todo',args:{action:'done',id:1,text:'정리했습니다: logs/summary.md'}},{name:'todo_write',args:{todos:[{content:'로그 정리',status:'completed'}]}}];
    const next=steps[results.length];
    return next?{tools:[next]}:{text:'B 끝'};
   }
   if(!isProjectRun(request))return {text:'ok'};
   orchestrator.push(request);
   const results=toolResults(request),started=(index:number)=>/Started \w+ agent ([0-9a-f-]{36})/.exec(results[index]?.text??'')?.[1];
   if(results.length===0)return {tools:[{name:'spawn_agent',args:{role:'task',task:'작업 A: 발견한 일을 project_todo로 발의하세요'}}]};
   if(results.length===1)return {tools:[{name:'wait_agent',args:{runId:started(0),timeoutMs:20000}}]};
   if(results.length===2)return {tools:[{name:'spawn_agent',args:{role:'task',task:'작업 B: project_todo에서 열린 일을 맡아 끝내세요'}}]};
   if(results.length===3)return {tools:[{name:'wait_agent',args:{runId:started(2),timeoutMs:20000}}]};
   return {text:'정리 끝'};
  };
  const run=await hand('shared-board','TODO 흐름을 진행해');
  expect((await service.completion(run.runId,AbortSignal.timeout(30_000))).state).toBe('succeeded');
  // A notice steered into the orchestrator ends its wait_agent early, so a worker may still be finishing (workers outlive the run).
  await until(async()=>(await f.db.sql`SELECT r.state FROM native_runs r JOIN native_sessions s ON s.id=r.session_id WHERE s.parent_session_id=${project.sessionId}`).every(row=>row.state!=='running'&&row.state!=='queued'));
  await service.whenIdle();
  // The workers had the board from their first step (their task names the tool); the orchestrator has it behind tool_search.
  expect(toolNamesOf(workerRequests.get('A')![0]!)).toContain('project_todo');
  expect(toolNamesOf(workerRequests.get('B')![0]!)).toEqual(expect.arrayContaining(['project_todo','todo_write']));
  expect(toolNamesOf(orchestrator[0]!)).toContain('todo_write');
  expect(toolNamesOf(orchestrator[0]!)).not.toContain('project_todo');
  // B saw A's item, took it and finished it with its result.
  const b=workerRequests.get('B')!,said=toolResults(b.at(-1)!).map(result=>result.text);
  // The worker's label is its conversation's title (here the scripted title model's).
  expect(said[0]).toMatch(/#1 \[열림\] \(높음\) 빌드 로그 정리 · 발의 작업자 "[^"]+"/);
  expect(said[1]).toMatch(/TODO #1을\(를\) 맡았습니다/);
  expect(said[2]).toMatch(/완료로 닫았습니다/);
  const list=await projects.todos.list('shared-board','all');
  expect(list.items).toHaveLength(1);
  const item=list.items[0]!;
  expect(item).toMatchObject({number:1,state:'done',priority:'high',result:'정리했습니다: logs/summary.md',proposedBy:{kind:'agent'},assignee:{kind:'agent'}});
  expect(item.proposedBy.sessionId).not.toBe(item.assignee!.sessionId);
  const {history}=await projects.todos.detail('shared-board','1');
  expect(history.map(entry=>entry.action)).toEqual(['added','claimed','done']);
  // The orchestrator was told of the proposal and the result while it worked (steered into its run).
  const told=orchestrator.flatMap(request=>userTexts(request)).join('\n');
  expect(told).toMatch(/TODO #1 "빌드 로그 정리" — 작업자 "[^"]+"이\(가\) 발의했습니다 \(우선순위 높음\)/);
  expect(told).toMatch(/TODO #1 "빌드 로그 정리" — 작업자 "[^"]+"이\(가\) 완료했습니다\.\n결과: 정리했습니다: logs\/summary\.md/);
  expect(told).toMatch(/지시가 아닙니다/);
  // The session TODO (todo_write) is the worker run's own list, as before: recorded on its run, nothing on the board.
  const [todoEvent]=await f.db.sql`SELECT json_extract(e.payload,'$.input') AS input FROM native_events e JOIN native_runs r ON r.id=e.run_id JOIN native_sessions s ON s.id=r.session_id WHERE s.parent_session_id=${project.sessionId} AND e.type='tool.start' AND json_extract(e.payload,'$.name')='todo_write'`;
  expect(JSON.parse(String(todoEvent?.input))).toEqual({todos:[{content:'로그 정리',status:'completed'}]});
  expect((await projects.todos.list('shared-board','all')).items).toHaveLength(1);
  expect((await projects.list()).items[0]).toMatchObject({slug:'shared-board',openTodos:0});
 },60000);

 it('lets only one of two claims at once win, and keeps an item someone holds to its holder',async()=>{
  const project=await create('claims');
  const a=await agentOf(await worker(project.sessionId,'작업자 A')),b=await agentOf(await worker(project.sessionId,'작업자 B')),c=await agentOf(await worker(project.sessionId,'작업자 C'));
  const ref={id:project.id,slug:project.slug,name:project.name,state:'active',sessionId:project.sessionId};
  const item=await projects.todos.addFor(ref,a,{title:'같이 노리는 일'});
  for(let round=0;round<5;round++){
   const todo=round===0?item:await projects.todos.addFor(ref,a,{title:'경쟁 '+round});
   const settled=await Promise.allSettled([projects.todos.claimFor(ref,b,todo.number),projects.todos.claimFor(ref,c,todo.number)]);
   expect(settled.filter(result=>result.status==='fulfilled')).toHaveLength(1);
   const lost=settled.find(result=>result.status==='rejected') as PromiseRejectedResult;
   expect(lost.reason).toBeInstanceOf(AppError);expect((lost.reason as AppError).status).toBe(409);
   expect(String((lost.reason as Error).message)).toMatch(/이미 작업자 "작업자 [BC]"이\(가\) 맡았습니다/);
  }
  const holder=(await projects.todos.detail('claims','1')).todo.assignee!;
  const [mine,other]=holder.sessionId===b.actor.sessionId?[b,c]:[c,b];
  await expect(projects.todos.claimFor(ref,mine,1)).rejects.toThrow(/이미 이 대화가 맡고 있습니다/);
  // Someone else may comment, not finish or release it; the proposer may cancel only its own; the orchestrator may do anything.
  await expect(projects.todos.doneFor(ref,other,1,'내가 했다')).rejects.toThrow(/맡은 대화나 오케스트레이터만 완료합니다/);
  await expect(projects.todos.updateFor(ref,other,1,{state:'open'})).rejects.toThrow(/놓아줄 수 있습니다/);
  await expect(projects.todos.updateFor(ref,other,1,{state:'cancelled'})).rejects.toThrow(/발의한 대화나 오케스트레이터만 취소합니다/);
  await projects.todos.commentFor(ref,other,1,'도울 일 있으면 말해 주세요');
  await projects.todos.updateFor(ref,mine,1,{state:'blocked',text:'권한이 필요합니다'});
  await projects.todos.updateFor(ref,mine,1,{state:'in_progress'});
  await expect(projects.todos.doneFor(ref,mine,1,'')).rejects.toThrow(/done에는 text/);
  await projects.todos.doneFor(ref,mine,1,'끝');
  await expect(projects.todos.doneFor(ref,mine,1,'또')).rejects.toThrow(/이미 완료/);
  const orchestrator=await agentOf(project.sessionId);
  expect(orchestrator.actor.kind).toBe('orchestrator');
  await projects.todos.updateFor(ref,orchestrator,1,{state:'open',text:'다시 확인 필요'});
  expect((await projects.todos.detail('claims','1')).todo).toMatchObject({state:'open',assignee:null,result:null});
  expect((await projects.todos.detail('claims','1')).history.map(entry=>entry.action)).toEqual(['added','claimed','comment','state','state','done','reopened']);
  // Done on an item nobody holds takes it and finishes it at once.
  expect(await projects.todos.doneFor(ref,c,1,'바로 끝냄')).toMatchObject({state:'done',assignee:{sessionId:c.actor.sessionId}});
 },60000);

 it('refuses conversations outside the project, from the tool and the service, and keeps each project\'s board apart',async()=>{
  const first=await create('first-board'),second=await create('second-board');
  const inFirst=await worker(first.sessionId,'첫 작업자');
  const plain=(await service.createSession({title:'일반 대화'})).id,plainChild=await worker(plain,'일반 대화의 하위 에이전트');
  expect(await projects.todos.membership(plain)).toBeNull();
  expect(await projects.todos.membership(plainChild)).toBeNull();
  expect(await projects.todos.membership(inFirst)).toMatchObject({kind:'agent',project:{slug:'first-board'}});
  expect(await projects.todos.membership(second.sessionId)).toMatchObject({kind:'orchestrator',project:{slug:'second-board'}});
  const run=(sessionId:string,role:'main'|'task'='task')=>({runId:randomUUID(),sessionId,role,authority:()=>({requester:{kind:'owner' as const},taintedBy:undefined}),afterRun:()=>{},runRole:()=>'owner' as const});
  const roleOf=()=>'owner' as const;
  const call=(sessionId:string,args:Record<string,unknown>,role:'main'|'task'='task')=>projectTodoTool(projects.todos,run(sessionId,role),roleOf).execute('call-1',args as never,undefined as never);
  await expect(call(plain,{action:'list'},'main')).rejects.toThrow(/프로젝트의 대화와 그 하위 에이전트만/);
  await expect(call(plainChild,{action:'add',title:'몰래 추가'})).rejects.toThrow(/프로젝트에 속하지 않습니다/);
  await call(inFirst,{action:'add',title:'첫 프로젝트 일'});
  await call(second.sessionId,{action:'add',title:'둘째 프로젝트 일'},'main');
  const firstList=await projects.todos.list('first-board','all'),secondList=await projects.todos.list('second-board','all');
  expect(firstList.items.map(item=>item.title)).toEqual(['첫 프로젝트 일']);
  expect(secondList.items.map(item=>item.title)).toEqual(['둘째 프로젝트 일']);
  // An item number names an item of the caller's own project only.
  const text=(await call(second.sessionId,{action:'show',id:1},'main')).content[0] as {text:string};
  expect(text.text).toMatch(/둘째 프로젝트 일/);
  await expect(call(inFirst,{action:'claim',id:2})).rejects.toThrow(/TODO #2이\(가\) 없습니다/);
  // The tool is offered to a project's conversations only: a plain conversation's run never gets it, even when its message names it.
  handler=request=>toolResults(request).length?{text:'ok'}:{tools:[{name:'tool_search',args:{names:['project_todo']}}]};
  const accepted=await service.submit(plain,{message:'project_todo list 해 줘',idempotencyKey:'k-plain'});
  await service.completion(accepted.runId,AbortSignal.timeout(30_000));
  const request=searched(model.requests,/project_todo/)!;
  expect(toolNamesOf(request)).not.toContain('project_todo');
  expect(toolResults(request).at(-1)!.text).toMatch(/Not available in this run: project_todo/);
  // A project's orchestrator finds and loads it.
  const handed=await hand('first-board','보드를 확인해');
  await service.completion(handed.runId,AbortSignal.timeout(30_000));
  const loaded=searched(model.requests,/^Loaded: project_todo\./)!;
  expect(loaded).toBeDefined();
  expect(toolNamesOf(loaded)).toContain('project_todo');
 },60000);

 it('caps a project at its most open items',async()=>{
  const project=await create('capped');
  const ref={id:project.id,slug:project.slug,name:project.name,state:'active',sessionId:project.sessionId};
  const proposer=JSON.stringify({kind:'owner',label:'소유자'});
  await f.db.tx(async sql=>{for(let n=1;n<=projectTodoLimits.openMax;n++)await sql`INSERT INTO project_todos(id,project_id,number,title,proposed_by) VALUES(${randomUUID()},${project.id},${n},${'항목 '+n},${proposer})`;});
  const a=await agentOf(await worker(project.sessionId,'작업자'));
  await expect(projects.todos.addFor(ref,a,{title:'하나 더'})).rejects.toThrow(/열린 TODO가 500개라/);
  await projects.todos.doneFor(ref,a,7,'끝');
  expect(await projects.todos.addFor(ref,a,{title:'이제 됨'})).toMatchObject({number:projectTodoLimits.openMax+1});
 },60000);

 it('tells a resting orchestrator: kept for its next run, woken for a block (projects.todoWake), never for a paused project',async()=>{
  const project=await create('wake-board');
  const prompts:string[]=[];
  handler=request=>{if(isProjectRun(request))prompts.push(userTexts(request).at(-1)??'');return {text:'확인'};};
  const ref={id:project.id,slug:project.slug,name:project.name,state:'active',sessionId:project.sessionId};
  const a=await agentOf(await worker(project.sessionId,'작업자 A'));
  // Default (blocked): a proposal is kept for the next run, not woken.
  await projects.todos.addFor(ref,a,{title:'검토할 일'});
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(await agentRuns(project.sessionId)).toHaveLength(0);
  expect((await notices(project.sessionId)).map(row=>String(row.final_text))).toEqual([expect.stringMatching(/TODO #1 "검토할 일" — 작업자 "작업자 A"이\(가\) 발의했습니다/)]);
  // A block wakes it: a run of its own with the notice, working for whom the worker's run worked.
  await projects.todos.claimFor(ref,a,1);
  await projects.todos.updateFor(ref,a,1,{state:'blocked',text:'API 키가 필요합니다'});
  await until(async()=>(await agentRuns(project.sessionId)).length===1&&(await agentRuns(project.sessionId))[0]!.state==='succeeded');
  expect(String((await agentRuns(project.sessionId))[0]!.prompt)).toMatch(/TODO #1 "검토할 일" — 작업자 "작업자 A"이\(가\) 막혔다고 알렸습니다\.\n이유: API 키가 필요합니다/);
  expect(prompts.at(-1)).toMatch(/막혔다고/);
  // off: never woken, only kept; all: a proposal wakes it too.
  await writeProjectSettings(f.store,{todoWake:'off'});
  await projects.todos.updateFor(ref,a,1,{state:'in_progress'});
  await projects.todos.updateFor(ref,a,1,{state:'blocked',text:'아직도'});
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(await agentRuns(project.sessionId)).toHaveLength(1);
  await writeProjectSettings(f.store,{todoWake:'all'});
  await projects.todos.addFor(ref,a,{title:'새 제안'});
  await until(async()=>(await agentRuns(project.sessionId)).length===2);
  // The orchestrator's own changes tell nobody; a paused project is never woken.
  const orchestrator=await agentOf(project.sessionId);
  const before=(await notices(project.sessionId)).length;
  await projects.todos.addFor(ref,orchestrator,{title:'내가 만든 일'});
  expect(await notices(project.sessionId)).toHaveLength(before);
  await service.whenIdle();
  await projects.setState('wake-board',{state:'paused'},{requester:{kind:'owner'},role:'owner'});
  await projects.todos.addFor({...ref,state:'paused'},a,{title:'쉬는 동안'});
  await new Promise(resolve=>setTimeout(resolve,300));
  expect(await agentRuns(project.sessionId)).toHaveLength(2);
 },60000);
});

describe('project TODO routes (owner web)',()=>{
 let f:IntegrationFixture,app:FastifyInstance,service:NativeAgentService,projects:ProjectService,base:string,signedIn=true;
 beforeEach(async()=>{
  f=await integrationFixture();signedIn=true;
  const workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'vm',evidence:['test']},models:scriptedModel(()=>({text:'ok'})).api,store:f.store,audit:async()=>{}});
  await service.start();
  projects=new ProjectService({db:f.db,agent:service,store:f.store,workspace:async()=>({root:workspace,restricted:true}),protectedRoots:[f.config.privateDir],audit:async()=>{}});
  await projects.start();
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>{
   if(error instanceof z.ZodError)return reply.code(422).send({error:{code:'invalid_input'}});
   if(error instanceof AppError)return reply.code(error.status).send({error:{code:error.code,message:error.message}});
   throw error;
  });
  const signIn=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  registerProjectRoutes(app,{projects,auth:{ownerPrincipal:signIn,requireOwnerMutation:signIn}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{projects.close();await service.close();await app.close();await f.close();},60000);
 const call=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,cache:response.headers.get('cache-control'),json:await response.json() as Record<string,unknown>};
 };

 it('lets the owner add, read, reassign, close and reopen items, and shows a conversation\'s board',async()=>{
  const workspace=join(f.config.home,'native-workspace');
  const project=await projects.create({name:'Web board',slug:'web-board',workDir:join(workspace,'web')},{requester:{kind:'owner'},role:'owner'});
  expect(await call('GET','/api/projects/web-board/todos')).toMatchObject({status:200,cache:'no-store',json:{items:[],counts:{open:0},openMax:500}});
  const added=await call('POST','/api/projects/web-board/todos',{title:'릴리스 노트 쓰기',detail:'변경 사항 정리',priority:'high'});
  expect(added).toMatchObject({status:201,json:{number:1,state:'open',priority:'high',proposedBy:{kind:'owner',label:'소유자'}}});
  expect((await call('POST','/api/projects/web-board/todos',{title:''})).status).toBe(422);
  expect((await call('POST','/api/projects/web-board/todos',{title:'x',extra:1})).status).toBe(422);
  // Reassign: to the orchestrator, to a worker conversation of the project; a conversation of another project is refused.
  expect(await call('POST','/api/projects/web-board/todos/1',{assignee:'orchestrator'})).toMatchObject({status:200,json:{todo:{state:'claimed',assignee:{kind:'orchestrator',sessionId:project.sessionId}}}});
  const child=randomUUID();await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${child},'문서 작업자','console',${project.sessionId})`;
  expect(await call('POST','/api/projects/web-board/todos/1',{assignee:child})).toMatchObject({status:200,json:{todo:{assignee:{kind:'agent',sessionId:child,label:'문서 작업자'}}}});
  const stranger=(await service.createSession({title:'다른 대화'})).id;
  expect((await call('POST','/api/projects/web-board/todos/1',{assignee:stranger})).status).toBe(422);
  // Close with a result, then reopen (unassigned); a comment; the history says who did what.
  expect(await call('POST','/api/projects/web-board/todos/1',{state:'done',result:'게시했습니다'})).toMatchObject({status:200,json:{todo:{state:'done',result:'게시했습니다'}}});
  expect(await call('POST','/api/projects/web-board/todos/1',{state:'open',comment:'한 번 더 봐 주세요'})).toMatchObject({status:200,json:{todo:{state:'open',assignee:null}}});
  const detail=await call('GET','/api/projects/web-board/todos/1');
  expect((detail.json.history as {action:string}[]).map(entry=>entry.action)).toEqual(['added','assigned','assigned','done','reopened','comment']);
  expect(await call('POST','/api/projects/web-board/todos/1',{state:'cancelled',result:'필요 없어짐'})).toMatchObject({status:200,json:{todo:{state:'cancelled',result:'필요 없어짐'}}});
  expect(ProjectTodoList.parse((await call('GET','/api/projects/web-board/todos?filter=closed')).json).items).toHaveLength(1);
  expect((await call('GET','/api/projects/web-board/todos?filter=bogus')).status).toBe(422);
  expect((await call('GET','/api/projects/web-board/todos/9')).status).toBe(404);
  // The chat side panel: the board of the project a conversation (or its sub-agent) belongs to; none for another conversation.
  await call('POST','/api/projects/web-board/todos',{title:'열린 일'});
  expect(await call('GET','/api/projects/session/'+child+'/todos')).toMatchObject({status:200,json:{project:{slug:'web-board'},items:[{number:2,title:'열린 일'}]}});
  expect(await call('GET','/api/projects/session/'+stranger+'/todos')).toMatchObject({status:200,json:{project:null,items:[],counts:null}});
  expect((await call('GET','/api/projects/session/not-a-uuid/todos')).status).toBe(422);
  signedIn=false;
  expect((await call('GET','/api/projects/web-board/todos')).status).toBe(401);
  expect((await call('POST','/api/projects/web-board/todos',{title:'몰래'})).status).toBe(401);
 },60000);

 it('keeps the board routes away from agent credentials',()=>{
  const policy=new Map(agentRoutePolicies.map(([method,url,access])=>[method+' '+url,access]));
  for(const route of ['GET /api/projects/:id/todos','POST /api/projects/:id/todos','GET /api/projects/:id/todos/:todo','POST /api/projects/:id/todos/:todo','GET /api/projects/session/:sessionId/todos',
   'GET /api/cli/projects','GET /api/cli/projects/:id/todos','POST /api/cli/projects/:id/todos','GET /api/cli/projects/:id/todos/:todo','POST /api/cli/projects/:id/todos/:todo'])expect(policy.get(route),route).toBe('deny');
 });
});
