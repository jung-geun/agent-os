import {randomUUID} from 'node:crypto';
import {mkdir,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {z} from 'zod';
import type {ModelSpec,ModelStreamRequest} from '@agent-os/contracts';
import type {NativeDirectRequester} from '@agent-os/contracts/native-agent';
import {ProjectDetail,ProjectList} from '@agent-os/contracts/projects';
import type {Database} from '@agent-os/db';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {NativeUsageStats} from '../../apps/control/src/native-stats.ts';
import {ProjectService} from '../../apps/control/src/projects.ts';
import {installProjects,projectTool} from '../../apps/control/src/project-tools.ts';
import {ProjectWake} from '../../apps/control/src/project-wake.ts';
import {ProjectChecks,checkMessage} from '../../apps/control/src/project-check.ts';
import {archiveProjectUsage,ProjectUsageService} from '../../apps/control/src/project-usage.ts';
import {projectSettingRows,writeProjectSettings} from '../../apps/control/src/project-setting-rows.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {wasManager} from '../../apps/control/src/native-requester.ts';
import {collectHistoryFamilies,newHistoryMemory} from '../../apps/control/src/metrics-history.ts';
import type {MetricsSources} from '../../apps/control/src/metrics-export.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,userTexts,type Turn} from './native-model.ts';

/*
 * Projects steps O3 (cost shown, never capped: owner decision D5) and O4 (periodic checks), docs/orchestrators.md §15: the migration,
 * the cost sums (today / month / total, API-equivalent with the API-key part, by model and conversation, the archive that outlives the
 * journal and survives a restart), where the cost shows (project tool, /usage, metrics history), the check schedule (due, skipped when
 * idle / busy / past the hourly most, never while paused, the interval settings), no privilege beyond an automation's, the leader
 * generation alone scheduling, one check across two leaders and across restarts, the project queue of 10 and the hourly most of 12.
 * Real SQLite, real NativeAgentService runs, scripted model.
 */
const spec=(id:string,name:string):z.infer<typeof ModelSpec>=>({...nativeSpec,id,name});
const sonnet=spec('claude-sonnet-4-5','Claude Sonnet 4.5'),opus=spec('claude-opus-4-5','Claude Opus 4.5'),haiku=spec('claude-haiku-4-5','Claude Haiku 4.5');
const isProjectRun=(request:ModelStreamRequest)=>systemPromptOf(request).includes('task orchestrator of project');
const lastUser=(request:ModelStreamRequest)=>userTexts(request).at(-1)??'';
const owner:NativeDirectRequester={kind:'owner'};
const hours=(n:number)=>new Date(Date.now()-n*3600_000).toISOString();
const gate=()=>{let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});return {held,release};};
const hash='0'.repeat(64);

/** A usage record as the agent journals it (model.usage), at `at`. */
async function usageEvent(db:Database,input:{sessionId:string;runId:string;at:string;connectionId:string;model:string;provider?:string;cost:number;input?:number;output?:number;cacheWrite?:number;cacheRead?:number}){
 const payload={source:'main',connectionId:input.connectionId,provider:input.provider??'anthropic',model:input.model,input:input.input??100,output:input.output??50,cacheRead:input.cacheRead??1000,cacheWrite:input.cacheWrite??10,cost:input.cost,costSource:'catalog',stopReason:'stop'};
 await db.sql`INSERT INTO native_events(session_id,run_id,type,payload,created_at) VALUES(${input.sessionId},${input.runId},'model.usage',${JSON.stringify(payload)},${input.at})`;
}
/** A project row with its conversation, a worker sub-session (a run in each) and an unrelated conversation. */
async function projectRows(db:Database,slug='costs'){
 const projectId=randomUUID(),sessionId=randomUUID(),workerSession=randomUUID(),otherSession=randomUUID(),mainRun=randomUUID(),workerRun=randomUUID(),otherRun=randomUUID();
 await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${sessionId},'프로젝트 · 비용','console')`;
 await db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id) VALUES(${projectId},${slug},'비용','/tmp/costs',${'proj-'+slug},${sessionId})`;
 await db.sql`UPDATE native_sessions SET project_id=${projectId} WHERE id=${sessionId}`;
 await db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${workerSession},'영수증 작업자','console',${sessionId})`;
 await db.sql`INSERT INTO native_sessions(id,title,channel) VALUES(${otherSession},'다른 대화','console')`;
 await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${mainRun},${sessionId},'main','p',${hash},'succeeded')`;
 await db.sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state) VALUES(${workerRun},${workerSession},${mainRun},'coding','p',${hash},'succeeded')`;
 await db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${otherRun},${otherSession},'main','p',${hash},'succeeded')`;
 return {projectId,sessionId,workerSession,otherSession,mainRun,workerRun,otherRun};
}

describe('migration 0043 (checks and usage archive)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{await f?.close();});
 it('is an additive (expand) migration whose constraints hold',async()=>{
  const text=await readFile(join(import.meta.dirname,'../../packages/db/migrations/0043_project_checks_usage.sql'),'utf8');
  expect(classifyMigration('0043_project_checks_usage.sql',text)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  const {projectId}=await projectRows(f.db);
  expect((await f.db.sql`SELECT check_minutes,last_check_at,last_check_outcome,cost_alert_day FROM projects WHERE id=${projectId}`)[0]).toMatchObject({check_minutes:null,last_check_at:null,last_check_outcome:null,cost_alert_day:null});
  await expect(f.db.sql`UPDATE projects SET check_minutes=10 WHERE id=${projectId}`).rejects.toThrow();
  await f.db.sql`UPDATE projects SET check_minutes=0 WHERE id=${projectId}`;
  await f.db.sql`UPDATE projects SET check_minutes=360 WHERE id=${projectId}`;
  expect((await f.db.sql`SELECT name FROM aos_migrations WHERE name='0043_project_checks_usage.sql'`).length).toBe(1);
 });
});

describe('project cost (step O3)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();});
 afterEach(async()=>{await f?.close();});
 it('sums the orchestrator and its workers today / this month / in total, API-key part apart, by model and conversation, with the archive',async()=>{
  const ids=await projectRows(f.db);
  // A fixed clock: 17 December, noon (local). Subscription connection "sub", API key "key", "gone" no longer configured.
  const now=new Date(2026,11,17,12,0).getTime(),local=(month:number,day:number,hour=10)=>new Date(2026,month,day,hour,0).toISOString();
  const stats=new NativeUsageStats(f.db,{connections:async()=>({items:[{id:'sub',account:{kind:'claude'}},{id:'key'}]}),retentionMs:30*24*3600_000,now:()=>now});
  const usage=new ProjectUsageService(f.db,()=>stats,{now:()=>now});
  await usageEvent(f.db,{sessionId:ids.sessionId,runId:ids.mainRun,at:local(11,17),connectionId:'sub',model:'claude-opus-4-5',cost:1.25});// today, orchestrator
  await usageEvent(f.db,{sessionId:ids.workerSession,runId:ids.workerRun,at:local(11,17,9),connectionId:'key',provider:'openai',model:'gpt-5-mini',cost:0.5});// today, worker, API key
  await usageEvent(f.db,{sessionId:ids.workerSession,runId:ids.workerRun,at:local(11,3),connectionId:'key',provider:'openai',model:'gpt-5-mini',cost:2});// this month
  await usageEvent(f.db,{sessionId:ids.sessionId,runId:ids.mainRun,at:local(10,25),connectionId:'gone',model:'claude-opus-4-5',cost:4});// last month
  await usageEvent(f.db,{sessionId:ids.otherSession,runId:ids.otherRun,at:local(11,17),connectionId:'sub',model:'claude-opus-4-5',cost:100});// not the project's
  // Older than the journal keeps: archived (as the agent's start does) and the rows dropped.
  await usageEvent(f.db,{sessionId:ids.workerSession,runId:ids.workerRun,at:local(9,20),connectionId:'key',provider:'openai',model:'gpt-5-mini',cost:8});
  const cutoff=new Date(now-30*24*3600_000).toISOString();
  await f.db.tx(async sql=>{await archiveProjectUsage(sql,cutoff);await sql`DELETE FROM native_events WHERE created_at<${cutoff}`;});
  const cost=await usage.cost(ids.projectId);
  expect(cost.todayUsd).toBeCloseTo(1.75,6);
  expect(cost.monthUsd).toBeCloseTo(3.75,6);
  expect(cost.totalUsd).toBeCloseTo(15.75,6);
  expect(cost.apiKey).toEqual({todayUsd:0.5,monthUsd:2.5,totalUsd:10.5});
  // Tokens: input + output + cache writes (cache reads are counted apart in the statistics): 160 per record.
  expect(cost).toMatchObject({todayTokens:320,monthTokens:480,tokens:800,requests:5});
  expect(cost.since).toBe(new Date(2026,9,20,10,0).toISOString().slice(0,10)+'T00:00:00.000Z');
  const detail=await usage.usage(ids.projectId,ids.sessionId);
  expect(detail.models.map(line=>[line.label,line.totalUsd,line.apiKeyUsd])).toEqual([['gpt-5-mini',10.5,10.5],['claude-opus-4-5',5.25,0]]);
  expect(detail.workers.map(line=>[line.label,line.detail,line.totalUsd])).toEqual([['오케스트레이터','프로젝트 대화',5.25],['영수증 작업자','코딩 작업자',10.5]]);
  expect(ProjectUsageService.line(cost)).toBe('프로젝트 비용(API 환산, 표시만): 오늘 $1.75 · 이번 달 $3.75 · 누계 $15.75 · 그중 API 키 실청구 오늘 $0.50 · 이번 달 $2.50 · 토큰 오늘 320 · 누계 800');
  // Archiving again (a second generation starting) counts nothing twice: the rows are gone.
  await f.db.tx(async sql=>{await archiveProjectUsage(sql,cutoff);});
  usage.invalidate();
  expect((await usage.cost(ids.projectId)).totalUsd).toBeCloseTo(15.75,6);
 });
});

describe('projects steps O3/O4 with the agent',()=>{
 let f:IntegrationFixture,workspace:string,service:NativeAgentService,projects:ProjectService,model:ReturnType<typeof scriptedModel>;
 let handler:(request:ModelStreamRequest)=>Turn;
 const notices:string[]=[];
 const build=async()=>{
  service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{},projectWakeMs:100});
  await service.start();
  projects=new ProjectService({db:f.db,agent:service,store:f.store,workspace:async()=>({root:workspace,restricted:false}),protectedRoots:[f.config.privateDir],audit:async()=>{},resumeCheckMs:50});
  await projects.start();
  installProjects(service,projects);
  await service.updateConfig({enabled:true,connectionId,model:sonnet.id,restrictToWorkspace:false});
 };
 const checks=(extra:Partial<ConstructorParameters<typeof ProjectChecks>[0]>={})=>new ProjectChecks({db:f.db,projects,agent:service,timer:false,leader:()=>true,notifyOwner:async text=>{notices.push(text);},...extra});
 beforeEach(async()=>{
  f=await integrationFixture();notices.length=0;
  workspace=join(f.config.home,'native-workspace');await mkdir(join(workspace,'app'),{recursive:true});
  handler=()=>({text:'ok'});
  model=scriptedModel(request=>handler(request),[sonnet,opus,haiku]);
  await build();
 },60000);
 afterEach(async()=>{projects?.close();await service?.close();await f?.close();},60000);
 const finish=(runId:string)=>service.completion(runId,AbortSignal.timeout(30_000));
 const create=(slug:string)=>projects.create({name:'Project '+slug,slug,workDir:join(workspace,'app')},{requester:owner,role:'owner'});
 /** Moves the project's clock back: created, last checked and its runs `n` hours earlier (as if that much time passed). */
 const age=async(projectId:string,sessionId:string,n:number,lastCheck:number|null=n)=>{
  await f.db.sql`UPDATE projects SET created_at=${hours(n+1)},last_check_at=${lastCheck===null?null:hours(lastCheck)} WHERE id=${projectId}`;
  await f.db.sql`UPDATE native_runs SET created_at=${hours(n+1)} WHERE session_id=${sessionId}`;
 };
 const checkRuns=async(sessionId:string)=>f.db.sql`SELECT id,state,prompt FROM native_runs WHERE session_id=${sessionId} AND idempotency_key LIKE 'project-check:%' ORDER BY created_at,rowid`;

 it('checks an active project when due, skips it when idle, and the run is no more than an automation',async()=>{
  const project=await create('checked');
  let seen='';
  handler=request=>{if(isProjectRun(request)&&/계기: 정기 점검/.test(lastUser(request)))seen=lastUser(request);return {text:'상태: 진행 중'};};
  const engine=checks();
  // Just created: the first check is one interval (6 h by default) away.
  expect(await engine.tick()).toEqual([]);
  // Due, nothing ever happened: skipped without a model call.
  await age(project.id,project.sessionId,7,null);
  expect(await engine.tick()).toEqual([{projectId:project.id,slug:'checked',outcome:'skipped-idle'}]);
  expect(await checkRuns(project.sessionId)).toHaveLength(0);
  expect((await projects.detail('checked')).project.check).toMatchObject({minutes:null,effectiveMinutes:360,lastOutcome:'skipped-idle'});
  // Something happened (a person's message), then the interval passed: one check run.
  expect((await finish((await service.submit(project.sessionId,{message:'환불 API 옮겨줘',idempotencyKey:'m1'},owner)).runId)).state).toBe('succeeded');
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  const [started]=await engine.tick();
  expect(started).toMatchObject({outcome:'started',runId:expect.any(String)});
  expect((await finish(started!.runId!)).state).toBe('succeeded');
  expect(seen).toMatch(/^\[AgentOS\] 계기: 정기 점검 \(6시간마다 · 지난 점검 뒤 활동이 있었습니다\)/);
  // The run works for an automation: role system, never a manager (no settings changes), whatever the project's access.
  const {requester}=await service.requesterOf(started!.runId!);
  expect(requester).toEqual({kind:'automation',id:'project-check:checked'});
  expect(service.requesterRole(requester)).toBe('system');
  expect(wasManager(requester)).toBe(false);
  // Not due again right away; when due again with nothing new since (the check run itself does not count), skipped.
  expect(await engine.tick()).toEqual([]);
  await age(project.id,project.sessionId,7);
  expect((await engine.tick())[0]).toMatchObject({outcome:'skipped-idle'});
  expect(await checkRuns(project.sessionId)).toHaveLength(1);
  // A failed newest run makes a check due work.
  await f.db.sql`UPDATE native_runs SET state='failed' WHERE id=${started!.runId!}`;
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect((await engine.tick())[0]).toMatchObject({outcome:'started'});
  expect(checkMessage({minutes:360,openAssignments:0,lastRunState:'failed',activity:false})).toMatch(/최근 실행이 실패했습니다/);
 },60000);

 it('skips while a run or workers work, past the hourly most of runs, and never checks paused projects or turned-off ones',async()=>{
  const project=await create('busy');
  const engine=checks();
  // A run working: skipped-busy.
  const {held,release}=gate();
  handler=()=>({hold:held,text:'끝'});
  const run=await service.submit(project.sessionId,{message:'긴 작업',idempotencyKey:'b1'},owner);
  await f.db.sql`UPDATE projects SET created_at=${hours(8)},last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect((await engine.tick())[0]).toMatchObject({outcome:'skipped-busy'});
  release();await finish(run.runId);
  // Twelve runs within the hour: skipped-hourly, and the limit holds for hand-overs and workers' wakes too.
  for(let n=0;n<12;n++)await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state) VALUES(${randomUUID()},${project.sessionId},'main',${'h'+n},'p',${hash},'succeeded')`;
  // Notices (recorded results, no model call) do not count.
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state) VALUES(${randomUUID()},${project.sessionId},'main','notice:x','',${hash},'succeeded')`;
  expect(await projects.runsLastHour(project.sessionId)).toBe(13);
  expect(await projects.runLimited(project.sessionId)).toBe(true);
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect((await engine.tick())[0]).toMatchObject({outcome:'skipped-hourly'});
  const main=(await service.createSession({title:'메인'})).id;
  await expect(projects.assign('busy',{message:'하나 더'},{sessionId:main,runId:randomUUID(),on:owner})).rejects.toMatchObject({code:'capacity_exceeded'});
  // Paused: never checked (its schedule stays as it was).
  await f.db.sql`UPDATE native_runs SET created_at=${hours(3)} WHERE session_id=${project.sessionId}`;
  await projects.setState('busy',{state:'paused'},{requester:owner,role:'owner'});
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect(await engine.tick()).toEqual([]);
  expect((await projects.detail('busy')).project.check).toMatchObject({effectiveMinutes:0,nextAt:null});
  await projects.setState('busy',{state:'active'},{requester:owner,role:'owner'});
  // Its own interval 0 turns its checks off; null follows projects.checkMinutes, which 0 turns off for all.
  await projects.setCheck('busy',{minutes:0},{requester:owner,role:'owner'});
  expect(await engine.tick()).toEqual([]);
  await projects.setCheck('busy',{minutes:null},{requester:owner,role:'owner'});
  await writeProjectSettings(f.store,{checkMinutes:0});
  expect(await engine.tick()).toEqual([]);
  await writeProjectSettings(f.store,{checkMinutes:360});
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect((await engine.tick())[0]).toMatchObject({outcome:'started'});
  // A member cannot change the interval; values outside 0 / 30–10080 are refused.
  await expect(projects.setCheck('busy',{minutes:60},{requester:{kind:'discord',userId:'u',manager:false},role:'member'})).rejects.toMatchObject({code:'forbidden'});
  await expect(projects.setCheck('busy',{minutes:10},{requester:owner,role:'owner'})).rejects.toThrow();
 },60000);

 it('schedules on the leader generation only, takes a due check once across two leaders, and continues after a restart',async()=>{
  const project=await create('leader');
  expect((await finish((await service.submit(project.sessionId,{message:'시작',idempotencyKey:'l1'},owner)).runId)).state).toBe('succeeded');
  await f.db.sql`UPDATE projects SET last_check_at=${hours(30)} WHERE id=${project.id}`;
  // A generation that does not hold the lease does nothing.
  const before=(await f.db.sql`SELECT last_check_at FROM projects WHERE id=${project.id}`)[0]!.last_check_at;
  expect(await checks({leader:()=>false}).tick()).toEqual([]);
  expect((await f.db.sql`SELECT last_check_at FROM projects WHERE id=${project.id}`)[0]!.last_check_at).toBe(before);
  expect(await checkRuns(project.sessionId)).toHaveLength(0);
  // Two generations that both believe they lead for a moment: one run (overdue by several intervals: still one).
  const [a,b]=await Promise.all([checks().tick(),checks().tick()]);
  expect([...a,...b].filter(item=>item.outcome==='started')).toHaveLength(1);
  expect(await checkRuns(project.sessionId)).toHaveLength(1);
  await finish(String((await checkRuns(project.sessionId))[0]!.id));
  // Control restarts: the schedule is in the database. Not due yet: nothing; due with activity: one check, and only one.
  projects.close();await service.close();
  await build();
  expect(await checks().tick()).toEqual([]);
  expect((await finish((await service.submit(project.sessionId,{message:'다시',idempotencyKey:'l2'},owner)).runId)).state).toBe('succeeded');
  await f.db.sql`UPDATE projects SET last_check_at=${hours(7)} WHERE id=${project.id}`;
  expect((await checks().tick()).map(item=>item.outcome)).toEqual(['started']);
  expect(await checks().tick()).toEqual([]);
  expect(await checkRuns(project.sessionId)).toHaveLength(2);
 },60000);

 it('holds 10 runs in a project queue (a conversation keeps 20), merges past them, and records workers\' results past the hourly most',async()=>{
  const project=await create('queue');
  const {held,release}=gate();
  handler=()=>({hold:held,text:'끝'});
  const first=await service.submit(project.sessionId,{message:'첫 작업',idempotencyKey:'q0'},owner);
  for(let n=1;n<=10;n++)await service.submit(project.sessionId,{message:'작업 '+n,idempotencyKey:'q'+n},{kind:'discord',userId:'m',manager:false});
  // Full: the 11th joins the newest queued run (same requester); an owner's message may not join a member's queued run, so it is refused.
  expect(await service.submit(project.sessionId,{message:'작업 11',idempotencyKey:'q11'},{kind:'discord',userId:'m',manager:false})).toMatchObject({merged:true,state:'queued'});
  await expect(service.submit(project.sessionId,{message:'작업 12',idempotencyKey:'q12'},{kind:'discord',userId:'m2',manager:false,guest:true})).rejects.toThrow(/프로젝트의 대기열\(10개\)/);
  const plain=(await service.createSession({title:'일반'})).id;
  await service.submit(plain,{message:'첫',idempotencyKey:'p0'},owner);
  for(let n=1;n<=20;n++)await service.submit(plain,{message:'일 '+n,idempotencyKey:'p'+n},{kind:'discord',userId:'m',manager:false});
  expect(await service.submit(plain,{message:'일 21',idempotencyKey:'p21'},{kind:'discord',userId:'m',manager:false})).toMatchObject({merged:true});
  await expect(service.submit(plain,{message:'일 22',idempotencyKey:'p22'},{kind:'discord',userId:'g',manager:false,guest:true})).rejects.toThrow(/이 대화의 대기열\(20개\)이 가득/);
  for(const row of await f.db.sql`SELECT id FROM native_runs WHERE state IN ('queued','running')`)await service.cancel(String(row.id));
  release();await finish(first.runId).catch(()=>undefined);
 },60000);

 it('shows the cost in project status, /usage of the project conversation, the list and the metrics history, and tells the owner once a day past the alert',async()=>{
  const project=await create('shown');
  const run=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${project.sessionId},'main','p',${hash},'succeeded')`;
  await usageEvent(f.db,{sessionId:project.sessionId,runId:run,at:new Date().toISOString(),connectionId,model:'claude-opus-4-5',cost:2.5});
  projects.usage.invalidate();
  const list=ProjectList.parse(await projects.list());
  expect(list.items[0]!.cost).toMatchObject({todayUsd:2.5,monthUsd:2.5,totalUsd:2.5,todayTokens:160});
  // The fixture connection is an API key: billed.
  expect(list.items[0]!.cost.apiKey.todayUsd).toBe(2.5);
  const detail=ProjectDetail.parse(await projects.detail('shown'));
  expect(detail.usage?.workers[0]).toMatchObject({label:'오케스트레이터',totalUsd:2.5});
  // /usage in the project's conversation carries the project line; another conversation does not.
  const usageAnswer=(await finish((await service.submit(project.sessionId,{message:'/usage',idempotencyKey:'u1'},owner)).runId)).finalText??'';
  expect(usageAnswer).toMatch(/프로젝트 비용\(API 환산, 표시만\): 오늘 \$2\.50 · 이번 달 \$2\.50 · 누계 \$2\.50/);
  const plain=(await service.createSession({title:'일반'})).id;
  expect((await finish((await service.submit(plain,{message:'/usage',idempotencyKey:'u2'},owner)).runId)).finalText??'').not.toMatch(/프로젝트 비용/);
  // The metrics history: series per project slug.
  const sources:MetricsSources={runs:async()=>[],tools:async()=>[],usage:async()=>[],quota:async()=>null,system:async()=>null};
  const families=await collectHistoryFamilies(sources,{activeRuns:async()=>[],runStates:async()=>[],usage:async()=>[],system:async()=>null,processes:()=>null,sessions:async()=>0,projects:()=>projects.metrics()},newHistoryMemory(),Date.now());
  const costFamily=families.find(family=>family.name==='agentos_project_cost_usd');
  expect(costFamily&&costFamily.type!=='histogram'?costFamily.samples:[]).toEqual(expect.arrayContaining([{labels:{project:'shown',window:'today'},value:2.5}]));
  // Off by default: no notice. At $1: told once today, not again.
  await checks().tick();
  expect(notices).toEqual([]);
  await writeProjectSettings(f.store,{costAlertUsd:1});
  await checks().tick();await checks().tick();
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatch(/프로젝트 "Project shown"\(shown\)의 오늘 비용이 \$2\.50로 알림 기준 \$1\.00을 넘었습니다.*실행은 멈추지 않습니다/);
  // Nothing was paused or refused for cost (D5).
  expect((await projects.get('shown')).state).toBe('active');
  // The settings rows exist in the shared catalogue.
  const rows=projectSettingRows(f.store);
  expect(rows.map(row=>row.key)).toEqual(expect.arrayContaining(['projects.checkMinutes','projects.costAlertUsd']));
  expect(()=>rows.find(row=>row.key==='projects.checkMinutes')!.parse('10')).toThrow();
  expect(rows.find(row=>row.key==='projects.costAlertUsd')!.parse('$5')).toBe(5);
 },60000);

 it('shows cost and the check in project status and changes the interval with project update (owner or manager only)',async()=>{
  const project=await create('tooled');
  const run=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${project.sessionId},'main','p',${hash},'succeeded')`;
  await usageEvent(f.db,{sessionId:project.sessionId,runId:run,at:new Date().toISOString(),connectionId,model:'claude-opus-4-5',cost:0.75});
  projects.usage.invalidate();
  const context=(requester:NativeDirectRequester)=>({runId:randomUUID(),sessionId:randomUUID(),role:'main' as const,authority:()=>({requester,taintedBy:undefined}),afterRun:()=>{}});
  const tool=(requester:NativeDirectRequester)=>projectTool(projects,context(requester),value=>service.requesterRole(value));
  const say=async(requester:NativeDirectRequester,args:Record<string,unknown>)=>((await tool(requester).execute('t',args,undefined as never)).content[0] as {text:string}).text;
  const status=await say(owner,{action:'status',project:'tooled'});
  expect(status).toMatch(/프로젝트 비용\(API 환산, 표시만\): 오늘 \$0\.75 · 이번 달 \$0\.75 · 누계 \$0\.75 · 그중 API 키 실청구/);
  expect(status).toMatch(/모델별 누계: claude-opus-4-5 \(Anthropic\) \$0\.75/);
  expect(status).toMatch(/정기 점검: 6시간마다\(기본\)/);
  expect(await say(owner,{action:'update',project:'tooled',checkMinutes:720})).toMatch(/정기 점검: 12시간마다/);
  expect((await projects.get('tooled')) && (await projects.checkOf('tooled')).minutes).toBe(720);
  await expect(say({kind:'automation',id:'a'},{action:'update',project:'tooled',checkMinutes:0})).rejects.toMatchObject({code:'forbidden'});
  expect(await say(owner,{action:'update',project:'tooled',checkMinutes:null})).toMatch(/6시간마다\(기본\)/);
 },60000);

 it('records workers\' results without a run past the hourly most of runs (ProjectWake)',async()=>{
  const told:{wake:boolean}[]=[];
  const wake=new ProjectWake({wakeable:()=>true,queued:async()=>false,notify:async(_id,_text,options)=>{told.push({wake:options.wake});return options.wake?'queued':'noted';},
   requesterOf:async()=>owner,working:()=>0,limited:async()=>true,onError:error=>{throw error;}},{debounceMs:10});
  wake.workerDone({runId:randomUUID(),conversationId:'c',parentRunId:randomUUID(),title:'일',state:'succeeded',finalText:'결과',errorMessage:null});
  await wake.flush();
  expect(told).toEqual([{wake:false}]);
  wake.close();
 });

 it('keeps a project\'s total after the journal drops old records at a restart (archive)',async()=>{
  const project=await create('archived');
  const run=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state) VALUES(${run},${project.sessionId},'main','p',${hash},'succeeded')`;
  await usageEvent(f.db,{sessionId:project.sessionId,runId:run,at:new Date(Date.now()-30.5*24*3600_000).toISOString(),connectionId,model:'claude-opus-4-5',cost:3});// past the 30-day journal, still in memory
  await usageEvent(f.db,{sessionId:project.sessionId,runId:run,at:new Date().toISOString(),connectionId,model:'claude-opus-4-5',cost:1});
  projects.usage.invalidate();
  expect((await projects.cost(project.id)).totalUsd).toBeCloseTo(4,6);
  projects.close();await service.close();
  await build();
  expect((await f.db.sql`SELECT count(*) AS n FROM native_events WHERE type='model.usage' AND session_id=${project.sessionId}`)[0]!.n).toBe(1);
  expect((await f.db.sql`SELECT cost FROM project_usage_archive WHERE project_id=${project.id}`).map(row=>Number(row.cost))).toEqual([3]);
  const cost=await projects.cost(project.id);
  expect(cost.totalUsd).toBeCloseTo(4,6);
  expect(cost.todayUsd).toBeCloseTo(1,6);
 },60000);
});
