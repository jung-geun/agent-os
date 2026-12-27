import Fastify,{type FastifyInstance} from 'fastify';
import {copyFile,mkdir,mkdtemp,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import {AppError,type ModelSpec,type ModelStreamRequest} from '@agent-os/contracts';
import type {NativeRequester} from '@agent-os/contracts/native-agent';
import {ProjectList,slugFrom} from '@agent-os/contracts/projects';
import {Database} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects} from '../../apps/control/src/project-tools.ts';
import {registerProjectRoutes} from '../../apps/control/src/projects-routes.ts';
import {readProjectSettings,writeProjectSettings} from '../../apps/control/src/project-setting-rows.ts';
import {AgentOSSettings} from '../../apps/control/src/agentos-settings.ts';
import {wasManager} from '../../apps/control/src/native-requester.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

/*
 * Projects, step O1 (docs/orchestrators.md §9, owner decisions §11): the migration, the entity and its resident orchestrator
 * conversation, the main agent's project tool (create / assign), project_report back to the main conversation, one orchestrator run
 * per project, the worker limit, no privilege escalation through a hand-over, heavy models, continuing after a restart, the routes.
 * Real SQLite, real NativeAgentService runs, scripted model.
 */
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name});
const sonnet=spec('claude-sonnet-4-5','Claude Sonnet 4.5'),opus=spec('claude-opus-4-5','Claude Opus 4.5'),haiku=spec('claude-haiku-4-5','Claude Haiku 4.5');
const isProjectRun=(request:ModelStreamRequest)=>systemPromptOf(request).includes('task orchestrator of project');
const isChild=(request:ModelStreamRequest)=>/(coding|task) agent started by AgentOS/.test(systemPromptOf(request));
const lastUser=(request:ModelStreamRequest)=>userTexts(request).at(-1)??'';

describe('projects migration (0040_projects.sql)',()=>{
 it('adds projects to a database that already has conversations, keeps them, and applies once',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'aos-projects-migrate-')),older=join(dir,'older');
  const all=join(import.meta.dirname,'../../packages/db/migrations');
  await mkdir(older);
  for(const name of (await readdir(all)).filter(name=>name.endsWith('.sql')&&name<'0040'))await copyFile(join(all,name),join(older,name));
  const db=new Database(join(dir,'m.db'));
  try{
   await db.migrate(older);
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES('11111111-1111-4111-8111-111111111111','예전 대화','console')`;
   await db.migrate();await db.migrate();
   const [session]=await db.sql`SELECT title,project_id FROM native_sessions WHERE id='11111111-1111-4111-8111-111111111111'`;
   expect(session).toMatchObject({title:'예전 대화',project_id:null});
   expect((await db.sql`SELECT name FROM aos_migrations WHERE name='0040_projects.sql'`).length).toBe(1);
   expect(db.raw.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
   // The constraints hold: a paused project names why, a slug is unique.
   const session2='22222222-2222-4222-8222-222222222222';
   await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${session2},'p','console')`;
   await expect(db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,state) VALUES('33333333-3333-4333-8333-333333333333','abc','x','/tmp','proj-abc',${session2},'paused')`).rejects.toThrow();
   await db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES('33333333-3333-4333-8333-333333333333','abc','x','/tmp','proj-abc',${session2})`;
   expect((await db.sql`SELECT state,max_workers,access,worker_tier FROM projects`)[0]).toMatchObject({state:'active',max_workers:8,access:'managers',worker_tier:'standard'});
  }finally{await db.close();await rm(dir,{recursive:true,force:true});}
 });
 it('makes slugs from names',()=>{
  expect(slugFrom('Payments Revamp 2')).toBe('payments-revamp-2');
  expect(slugFrom('결제')).toMatch(/^project/);
 });
});

describe('projects (task orchestrators)',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService,projects:ProjectService,model:ReturnType<typeof scriptedModel>;
 let handler:(request:ModelStreamRequest)=>Turn;
 const notices:string[]=[];
 const build=async()=>{
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await service.start();
  service.chatRoster=()=>({isAllowed:userId=>userId!=='stranger',isManager:userId=>userId==='mgr'});
  service.discordManager=userId=>userId==='mgr';
  projects=new ProjectService({db:f.db,agent:service,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{},notifyOwner:async text=>{notices.push(text);},resumeCheckMs:50});
  await projects.start();
  installProjects(service,projects);
  await service.updateConfig({enabled:true,connectionId,model:sonnet.id,restrictToWorkspace:false});
 };
 beforeEach(async()=>{
  f=await integrationFixture();notices.length=0;
  workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'app'),{recursive:true});
  handler=()=>({text:'ok'});
  model=scriptedModel(request=>handler(request),[sonnet,opus,haiku]);
  await build();
 },60000);
 afterEach(async()=>{projects?.close();await service?.close();await f?.close();},60000);
 const owner:NativeRequester={kind:'owner'};
 const finish=(runId:string)=>service.completion(runId,AbortSignal.timeout(30_000));
 const create=(name:string,extra:Record<string,unknown>={})=>projects.create({name,workDir:join(workspace,'app'),...extra},{requester:owner,role:'owner'});
 const projectRuns=async(sessionId:string)=>f.db.sql`SELECT id,state,model FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at,rowid`;
 const until=async(check:()=>Promise<boolean>,ms=15_000)=>{const end=Date.now()+ms;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,25));}throw new Error('timed out');};
 const console0=async()=>(await service.createSession({title:'메인 대화'})).id;

 it('creates a project with its conversation; the owner, a manager and the main agent may, members and guests may not',async()=>{
  const project=await create('결제 모듈 개편',{slug:'payments'});
  expect(project).toMatchObject({slug:'payments',state:'active',maxWorkers:8,access:'managers',vaultProject:'proj-payments',workerTier:'standard'});
  const [session]=await f.db.sql`SELECT project_id,channel FROM native_sessions WHERE id=${project.sessionId}`;
  expect(session).toMatchObject({project_id:project.id,channel:'console'});
  expect(notices).toEqual([]);
  // A manager (chat) may; the owner is told (D1).
  const managed=await projects.create({name:'Docs',workDir:join(workspace,'app')},{requester:{kind:'discord',userId:'mgr',manager:true},role:'manager'});
  expect(managed.slug).toBe('docs');expect(notices.at(-1)).toMatch(/새 프로젝트 "Docs"/);
  for(const role of ['member','guest','system'] as const)await expect(projects.create({name:'Nope',workDir:join(workspace,'app')},{requester:{kind:'discord',userId:'u1',manager:false},role})).rejects.toMatchObject({code:'forbidden'});
  await expect(create('dup',{slug:'payments'})).rejects.toMatchObject({code:'conflict'});
  await expect(create('outside',{workDir:f.config.privateDir})).rejects.toMatchObject({code:'invalid_input'});
  // The main agent, for the owner: project create from a console conversation.
  handler=request=>{
   const results=toolResults(request);
   if(!results.length)return {tools:[{name:'project',args:{action:'create',name:'Infra',workDir:join(workspace,'app'),charter:'클러스터 이전'}}]};
   return {text:'만들었습니다'};
  };
  const main=await console0();
  const run=await service.submit(main,{message:'project 하나 만들어줘',idempotencyKey:'k-create'});
  expect((await finish(run.runId)).state).toBe('succeeded');
  expect((await projects.get('infra')).charter).toBe('클러스터 이전');
  expect(notices.at(-1)).toMatch(/메인 에이전트가/);
  // A member's run is refused by the tool.
  handler=request=>{
   const done=toolResults(request).length;
   if(!done)return {tools:[{name:'project',args:{action:'create',name:'Member project',workDir:join(workspace,'app')}}]};
   if(done===1)return {tools:[{name:'project',args:{action:'list'}}]};
   if(done===2)return {tools:[{name:'project',args:{action:'status',project:'payments'}}]};
   return {text:'끝'};
  };
  const member=await service.submitExternal({channel:'discord',externalRef:'chan-member',title:'member',message:'project 만들어줘',idempotencyKey:'k-m',sender:'u1',origin:{kind:'guild',channelId:'c1',userId:'u1'}});
  expect((await finish(member.runId)).state).toBe('succeeded');
  const [refused,listed,status]=toolResults(model.requests.at(-1)!);
  expect(refused!.text).toMatch(/소유자나 관리자/);
  // A member sees only projects open to members (all of these are managers-only).
  expect(listed!.text).toMatch(/^프로젝트가 없습니다/);
  expect(status!.text).toMatch(/managers 접근이라/);
  await expect(projects.get('member-project')).rejects.toMatchObject({code:'not_found'});
 },60000);

 it('hands work to a project: a message into its conversation that starts a heavy run, for the same requester, and reports back',async()=>{
  const project=await create('결제 모듈 개편',{slug:'payments'});
  const main=await console0();
  // The owner chose heavy main conversations (orchestrator.mainTier); without that choice the default model runs them (below).
  await writeProjectSettings(f.store,{mainTier:'heavy'});
  let mainPrompt='',projectPrompt='',projectTools:string[]=[];
  handler=request=>{
   if(isProjectRun(request)){
    projectPrompt=systemPromptOf(request);projectTools=((request.context as {tools?:{name:string}[]}).tools??[]).map(tool=>tool.name);
    if(!toolResults(request).length)return {tools:[{name:'project_report',args:{kind:'done',text:'환불 API를 옮겼습니다',status:'## 상태\n환불 완료'}}]};
    return {text:'하달 처리 끝'};
   }
   mainPrompt=systemPromptOf(request);
   if(!toolResults(request).length)return {tools:[{name:'project',args:{action:'assign',project:'payments',message:'환불 API를 새 서비스로 옮겨줘'}}]};
   return {text:'하달했습니다'};
  };
  const run=await service.submit(main,{message:'payments project에 환불 작업 맡겨줘',idempotencyKey:'k-assign'});
  expect((await finish(run.runId)).state).toBe('succeeded');
  // The main conversation runs heavy (D2, chosen) and names the projects in one line.
  expect((await f.db.sql`SELECT model FROM native_runs WHERE id=${run.runId}`)[0]!.model).toBe(opus.id);
  expect(mainPrompt).toMatch(/Projects: payments\(active\) — hand their work to them with project assign\./);
  const [assignment]=await f.db.sql`SELECT * FROM project_assignments WHERE project_id=${project.id}`;
  expect(assignment).toMatchObject({from_session:main,from_run:run.runId});
  const runs=await projectRuns(project.sessionId);
  expect(runs).toHaveLength(1);
  expect(runs[0]!.id).toBe(assignment!.run_id);
  expect((await finish(String(runs[0]!.id))).state).toBe('succeeded');
  // The project's orchestrator: heavy model, its block, project_report instead of project.
  expect((await projectRuns(project.sessionId))[0]!.model).toBe(opus.id);
  expect(projectPrompt).toMatch(/task orchestrator of project "결제 모듈 개편" \(payments\)/);
  expect(projectTools).toContain('project_report');expect(projectTools).not.toContain('project');
  // Its requester is the hand-over, on the owner: the same role, never a manager.
  const {requester}=await service.requesterOf(String(runs[0]!.id));
  expect(requester).toMatchObject({kind:'orchestrator',sessionId:main,runId:run.runId,on:{kind:'owner'}});
  expect(service.requesterRole(requester)).toBe('owner');
  expect(wasManager(requester)).toBe(false);
  // The report finished the hand-over and was left in the main conversation for its next run (the main run had ended).
  await until(async()=>(await f.db.sql`SELECT state FROM project_assignments WHERE id=${String(assignment!.id)}`)[0]!.state==='done');
  expect((await f.db.sql`SELECT result_summary FROM project_assignments WHERE id=${String(assignment!.id)}`)[0]!.result_summary).toBe('환불 API를 옮겼습니다');
  expect((await projects.get('payments')).statusMd).toBe('## 상태\n환불 완료');
  const notice=await f.db.sql`SELECT final_text FROM native_runs WHERE session_id=${main} AND idempotency_key LIKE 'notice:project-report:%'`;
  expect(String(notice[0]?.final_text)).toMatch(/완료 보고.*\n환불 API를 옮겼습니다/);
  let next='';
  handler=request=>{next=userTexts(request).join('\n');return {text:'확인'};};
  const later=await service.submit(main,{message:'어떻게 됐어?',idempotencyKey:'k-next'});
  await finish(later.runId);
  expect(next).toMatch(/프로젝트 "결제 모듈 개편"\(payments\)의 완료 보고/);
  // The list shows it with cost (shown only) and the last activity.
  const list=ProjectList.parse(await projects.list());
  expect(list.items[0]).toMatchObject({slug:'payments',runState:'succeeded',openAssignments:0});
  expect(list.items[0]!.cost.totalUsd).toBeGreaterThanOrEqual(0);
  expect(list.settings).toEqual({enabled:true,maxWorkers:8,tier:'heavy',mainTier:'heavy',checkMinutes:360,costAlertUsd:0,todoWake:'blocked'});
  // orchestrator.mainTier default: the main conversation keeps the default model; a project keeps heavy.
  await writeProjectSettings(f.store,{mainTier:'default'});
  handler=()=>({text:'ok'});
  const plain=await service.submit(main,{message:'안녕',idempotencyKey:'k-plain'});
  await finish(plain.runId);
  expect((await f.db.sql`SELECT model FROM native_runs WHERE id=${plain.runId}`)[0]!.model).toBe(sonnet.id);
 },60000);

 it('main conversations follow the default model unless the owner chose heavy (mainTier default, 2026-12-20: Discord did not follow a changed default)',async()=>{
  // No explicit choice: the default model itself, and the chosen-marker keeps an old file's "heavy" from counting.
  expect((await readProjectSettings(f.store)).mainTier).toBe('default');
  await f.store.set('projects-settings.json',JSON.stringify({mainTier:'heavy'}));
  expect((await readProjectSettings(f.store)).mainTier).toBe('default');
  handler=()=>({text:'ok'});
  const first=await service.submit(await console0(),{message:'안녕',idempotencyKey:'k-follow-1'});
  await finish(first.runId);
  expect((await f.db.sql`SELECT model FROM native_runs WHERE id=${first.runId}`)[0]!.model).toBe(sonnet.id);
  // The owner changes the default model: the next run of a conversation that chose none follows it at once.
  await service.updateConfig({enabled:true,connectionId,model:haiku.id,restrictToWorkspace:false});
  const second=await service.submit(await console0(),{message:'다시',idempotencyKey:'k-follow-2'});
  await finish(second.runId);
  expect((await f.db.sql`SELECT model FROM native_runs WHERE id=${second.runId}`)[0]!.model).toBe(haiku.id);
  // Chosen heavy counts: the provider's heavy model, and /model says why.
  await writeProjectSettings(f.store,{mainTier:'heavy'});
  expect((await readProjectSettings(f.store)).mainTier).toBe('heavy');
 },60000);

 it('a Discord conversation follows a changed default model; its own choice stays, and /model says which it is',async()=>{
  const send=async(ref:string,message:string,key:string)=>{const accepted=await service.submitExternal({channel:'discord',externalRef:ref,title:'t',message,idempotencyKey:key});await finish(accepted.runId);return accepted.runId;};
  const modelOf=async(runId:string)=>String((await f.db.sql`SELECT model FROM native_runs WHERE id=${runId}`)[0]!.model);
  const view=async(ref:string)=>(await service.side({channel:'discord',externalRef:ref,message:'/model'}))!.text;
  const config={enabled:true,connectionId,restrictToWorkspace:false};
  expect(await modelOf(await send('chan-a','안녕','d-a1'))).toBe(sonnet.id);
  expect(await view('chan-a')).toMatch(/이 대화의 모델: .*Sonnet.*기본 모델을 따름/);
  // The owner changes the default model: the next message of a conversation that chose none runs on it, and the status line says so.
  await service.updateConfig({...config,model:haiku.id});
  const next=await send('chan-a','다시','d-a2');
  expect(await modelOf(next)).toBe(haiku.id);
  expect(await view('chan-a')).toMatch(/이 대화의 모델: .*Haiku.*기본 모델을 따름/);
  const [started]=await f.db.sql`SELECT payload FROM native_events WHERE run_id=${next} AND type='run.started'`;
  expect((started!.payload as {model:string}).model).toBe(haiku.id);
  // A conversation that chose its own model (/model) keeps it when the default changes again, and says "이 대화만 … (기본 …)".
  await send('chan-b','/model claude-opus-4-5','d-b1');
  await service.updateConfig({...config,model:sonnet.id});
  expect(await modelOf(await send('chan-b','질문','d-b2'))).toBe(opus.id);
  expect(await view('chan-b')).toMatch(/이 대화의 모델: .*Opus.*이 대화만 \(기본 .*Sonnet.*\)/);
  expect(await modelOf(await send('chan-a','또','d-a3'))).toBe(sonnet.id);
  // Only an explicit orchestrator.mainTier "heavy" puts a conversation that chose none on the heavy model, and /model names the tier.
  await writeProjectSettings(f.store,{mainTier:'heavy'});
  expect(await modelOf(await send('chan-c','안녕','d-c1'))).toBe(opus.id);
  expect(await view('chan-c')).toMatch(/이 대화의 모델: .*Opus.*메인 대화 등급 heavy \(기본 .*Sonnet/);
 },60000);

 it('runs one orchestrator run per project at a time: a lower role waits, the same role steers in',async()=>{
  const project=await create('Queue',{slug:'queue',access:'members'});
  const main=await console0();
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  let first=true;
  handler=request=>{
   if(isProjectRun(request)&&first){first=false;return {hold:held,text:'첫 작업 끝'};}
   return {text:'끝'};
  };
  const a=await projects.assign('queue',{message:'첫 번째 일'},{sessionId:main,runId:'00000000-0000-4000-8000-000000000001',on:owner});
  await until(async()=>(await projectRuns(project.sessionId)).some(row=>row.state==='running'));
  // A member's hand-over does not go into the owner's run: it waits as a run of its own.
  const b=await projects.assign('queue',{message:'두 번째 일'},{sessionId:main,runId:'00000000-0000-4000-8000-000000000002',on:{kind:'discord',userId:'u1',manager:false}});
  expect(b.accepted.steered).toBeFalsy();
  expect(b.accepted.state).toBe('queued');
  // The owner's second one goes into the working run.
  const c=await projects.assign('queue',{message:'세 번째 일'},{sessionId:main,runId:'00000000-0000-4000-8000-000000000003',on:owner});
  expect(c.accepted).toMatchObject({steered:true,runId:a.accepted.runId});
  const states=(await projectRuns(project.sessionId)).map(row=>row.state);
  expect(states.filter(state=>state==='running')).toHaveLength(1);
  expect(states.filter(state=>state==='queued')).toHaveLength(1);
  // The same text again within ten minutes is refused.
  await expect(projects.assign('queue',{message:'첫 번째 일'},{sessionId:main,runId:'00000000-0000-4000-8000-000000000004',on:owner})).rejects.toMatchObject({code:'conflict'});
  release();
  await finish(a.accepted.runId);
  expect((await finish(b.accepted.runId)).state).toBe('succeeded');
  // The member's hand-over ran with member rights.
  const {requester}=await service.requesterOf(b.accepted.runId);
  expect(service.requesterRole(requester)).toBe('member');
 },60000);

 it('refuses hand-overs that would raise rights or leave the project\'s access',async()=>{
  await create('Managers only',{slug:'managed'});
  const main=await console0();
  const from=(on:NativeRequester|null)=>({sessionId:main,runId:'00000000-0000-4000-8000-000000000009',on:on as never});
  await expect(projects.assign('managed',{message:'m'},from({kind:'discord',userId:'u1',manager:false}))).rejects.toMatchObject({code:'forbidden'});
  await expect(projects.assign('managed',{message:'g'},from({kind:'discord',userId:'g1',manager:false,guest:true}))).rejects.toMatchObject({code:'forbidden'});
  await expect(projects.assign('managed',{message:'n'},from(null))).rejects.toMatchObject({code:'forbidden'});
  // A project never hands work to another project.
  const other=await create('Other',{slug:'other'});
  await expect(projects.assign('managed',{message:'p'},{sessionId:other.sessionId,runId:'00000000-0000-4000-8000-000000000008',on:owner})).rejects.toMatchObject({code:'forbidden'});
  // A hand-over never changes settings, even on the owner's behalf.
  const settings=new AgentOSSettings({agent:{} as never,store:f.store,audit:async()=>{}});
  const refusal=settings.authorize({runId:'r',sessionId:'s',role:'main',authority:()=>({requester:{kind:'orchestrator',sessionId:main,runId:'00000000-0000-4000-8000-000000000009',on:owner},taintedBy:undefined}),afterRun:()=>undefined});
  expect(refusal).toMatchObject({refusal:expect.stringMatching(/하달한 작업은 설정을 바꿀 수 없습니다/)});
  // A paused project takes no work; resuming takes it again.
  await projects.setState('managed',{state:'paused'},{requester:owner,role:'owner'});
  await expect(projects.assign('managed',{message:'paused'},from(owner))).rejects.toMatchObject({code:'project_paused'});
  await expect(projects.setState('managed',{state:'active'},{requester:{kind:'discord',userId:'u1',manager:false},role:'member'})).rejects.toMatchObject({code:'forbidden'});
  await projects.setState('managed',{state:'active'},{requester:owner,role:'owner'});
  // projects.enabled off refuses new work.
  await writeProjectSettings(f.store,{enabled:false});
  await expect(projects.assign('managed',{message:'off'},from(owner))).rejects.toMatchObject({code:'projects_disabled'});
 },60000);

 it('limits a project to its worker count (projects.maxWorkers, default 8)',async()=>{
  const project=await create('Workers',{slug:'workers'});
  expect(projects.workerLimit(project.sessionId)).toBe(8);
  expect(projects.workerLimit('00000000-0000-4000-8000-00000000000a')).toBeNull();
  await writeProjectSettings(f.store,{maxWorkers:2});
  expect(projects.workerLimit(project.sessionId)).toBe(2);
  let spawned:string[]=[];
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  handler=request=>{
   if(isChild(request))return {hold:held,text:'child done'};
   if(!isProjectRun(request))return {text:'ok'};
   const results=toolResults(request);
   if(!results.length)return {tools:[1,2,3].map(n=>({name:'spawn_agent',args:{role:'task',task:'일 '+n}}))};
   if(results.length===3){spawned=results.map(result=>result.text);release();return {tools:[{name:'wait_agent',args:{runIds:results.flatMap(result=>/agent ([0-9a-f-]{36})/.exec(result.text)?.[1]??[]),timeoutMs:20000}}]};}
   return {text:'done'};
  };
  const main=await console0();
  const {accepted}=await projects.assign('workers',{message:'세 개로 나눠서 해'},{sessionId:main,runId:'00000000-0000-4000-8000-00000000000b',on:owner});
  expect((await finish(accepted.runId)).state).toBe('succeeded');
  expect(spawned.filter(text=>/^Started task agent/.test(text))).toHaveLength(2);
  expect(spawned.filter(text=>/작업자\(하위 에이전트\)를 동시에 2개까지/.test(text))).toHaveLength(1);
  expect((await readProjectSettings(f.store)).maxWorkers).toBe(2);
 },60000);

 it('continues the project conversation after a restart',async()=>{
  const project=await create('Resident',{slug:'resident'});
  const main=await console0();
  handler=()=>({text:'첫 일 끝'});
  const first=await projects.assign('resident',{message:'기억할 단어는 파란우산'},{sessionId:main,runId:'00000000-0000-4000-8000-00000000000c',on:owner});
  await finish(first.accepted.runId);
  projects.close();await service.close();
  await build();
  let seen='';
  handler=request=>{if(isProjectRun(request))seen=userTexts(request).join('\n');return {text:'두 번째 일 끝'};};
  const second=await projects.assign('resident',{message:'아까 단어가 뭐였지?'},{sessionId:main,runId:'00000000-0000-4000-8000-00000000000d',on:owner});
  expect(second.project.sessionId).toBe(project.sessionId);
  await finish(second.accepted.runId);
  expect(seen).toMatch(/파란우산/);
  expect(seen).toMatch(/아까 단어가 뭐였지/);
  expect(lastUser(model.requests.at(-1)!)).toMatch(/아까 단어/);
 },60000);

 it('keeps a hand-over open across an upgrade restart and follows the run that continues it',async()=>{
  const project=await create('Upgrade',{slug:'upgrade'});
  const main=await console0();
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  handler=request=>isProjectRun(request)&&!toolResults(request).length?{hold:gate,tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'이어서 끝냈습니다'};
  const {accepted,assignment}=await projects.assign('upgrade',{message:'오래 걸리는 일'},{sessionId:main,runId:'00000000-0000-4000-8000-00000000000e',on:owner});
  await until(async()=>model.requests.some(isProjectRun));
  const drained=service.drainForRestart({upgradeId:'11111111-2222-3333-4444-555555555555',kind:'upgrade'},{graceMs:10_000});
  release();
  expect(await drained).toMatchObject({suspended:1});
  expect((await f.db.sql`SELECT state FROM project_assignments WHERE id=${assignment.id}`)[0]!.state).not.toMatch(/done|failed/);
  projects.close();await service.close();
  await build();
  await service.resumeAfterRestart('succeeded');
  await until(async()=>(await f.db.sql`SELECT state FROM project_assignments WHERE id=${assignment.id}`)[0]!.state==='done');
  const [row]=await f.db.sql`SELECT run_id,result_summary FROM project_assignments WHERE id=${assignment.id}`;
  expect(row!.run_id).not.toBe(accepted.runId);
  expect(row!.result_summary).toBe('이어서 끝냈습니다');
  const runs=await projectRuns(project.sessionId);
  expect(runs.map(run=>run.state)).toEqual(['interrupted','succeeded']);
  // The assignment is marked done before its independently journaled notice settles.
  const notices=()=>f.db.sql`SELECT state,final_text FROM native_runs WHERE session_id=${main} AND idempotency_key LIKE 'notice:project-done:%'`;
  await until(async()=>(await notices()).some(item=>item.state==='succeeded'));
  expect((await notices()).map(item=>String(item.final_text))).toEqual([expect.stringMatching(/하달 #[0-9a-f]{8}을\(를\) 마쳤습니다\.\n이어서 끝냈습니다/)]);
 },60000);
});

describe('projects routes',()=>{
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
  const owner=async()=>{if(!signedIn)throw new AppError('unauthorized','Owner sign-in required',401);return f.owner;};
  registerProjectRoutes(app,{projects,auth:{ownerPrincipal:owner,requireOwnerMutation:owner}});
  base=await app.listen({host:'127.0.0.1',port:0});
 },60000);
 afterEach(async()=>{projects.close();await service.close();await app.close();await f.close();},60000);
 const call=async(method:string,path:string,body?:unknown)=>{
  const response=await fetch(base+path,{method,headers:body===undefined?{}:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {status:response.status,cache:response.headers.get('cache-control'),json:await response.json() as Record<string,unknown>};
 };
 it('lists, creates, shows and pauses projects for the owner only',async()=>{
  const workspace=join(f.config.home,'native-workspace');
  expect(await call('GET','/api/projects')).toMatchObject({status:200,cache:'no-store',json:{items:[]}});
  const created=await call('POST','/api/projects',{name:'Web project',workDir:join(workspace,'web')});
  expect(created).toMatchObject({status:201,json:{slug:'web-project',state:'active'}});
  // Restricted to the workspace: a folder outside is refused.
  expect((await call('POST','/api/projects',{name:'Outside',workDir:'/etc'})).status).toBe(422);
  expect((await call('POST','/api/projects',{name:'Relative',workDir:'relative/path'})).status).toBe(422);
  const detail=await call('GET','/api/projects/web-project');
  expect(detail).toMatchObject({status:200,json:{project:{slug:'web-project'},assignments:[]}});
  expect(await call('POST','/api/projects/web-project/state',{state:'paused'})).toMatchObject({status:200,json:{state:'paused',pausedReason:'owner'}});
  expect((await call('GET','/api/projects/missing')).status).toBe(404);
  signedIn=false;
  expect((await call('GET','/api/projects')).status).toBe(401);
 },60000);
 it('round-trips owner run settings, refuses invalid replacements, and clears to existing defaults',async()=>{
  const root=join(f.config.home,'native-workspace'),workDir=join(root,'new checkout');await mkdir(workDir);
  const created=await call('POST','/api/projects',{name:'Settings fixture',workDir:root});
  expect(created.status).toBe(201);
  const path='/api/projects/'+created.json.id+'/run-settings';
  const local={name:'Renamed fixture',defaults:{environment:{kind:'local'},workDir,repository:'https://example.invalid/team/source.git',branch:'release/test',allowedHarnesses:['native','antigravity'],preferredHarness:'antigravity'}};
  expect(await call('PUT',path,local)).toMatchObject({status:200,cache:'no-store',json:local});
  expect(await call('GET',path)).toMatchObject({status:200,json:local});
  expect(await projects.runDefaultsFor(String(created.json.sessionId))).toEqual(local.defaults);
  const remote={name:local.name,defaults:{...local.defaults,environment:{kind:'dev-host',host:'fake-dev'},workDir:'/remote/project',allowedHarnesses:['native'],preferredHarness:'native'}};
  expect(await call('PUT',path,{...local,defaults:{...local.defaults,workDir:'/etc'}})).toMatchObject({status:422});
  expect(await call('PUT',path,{...remote,defaults:{...remote.defaults,allowedHarnesses:['native','antigravity']}})).toMatchObject({status:422});
  expect(await call('PUT',path,remote)).toMatchObject({status:200,json:remote});
  signedIn=false;
  expect(await call('GET',path)).toMatchObject({status:401});
  expect(await call('PUT',path,local)).toMatchObject({status:401});
  signedIn=true;
  expect(await call('GET',path)).toMatchObject({status:200,json:remote});
  expect(await call('PUT',path,{name:local.name,defaults:{}})).toMatchObject({status:200,json:{name:local.name,defaults:{}}});
  expect(await projects.runDefaultsFor(String(created.json.sessionId))).toEqual({});
 });

});
