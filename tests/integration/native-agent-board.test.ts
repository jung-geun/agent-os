import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import type {Database} from '@agent-os/db';
import type {BoardInput} from '@agent-os/contracts/native-agent-board';
import {AgentBoards,boardLimits,type BoardActor} from '../../apps/control/src/native-agent-board.ts';
import {writeEagerTools} from '../../apps/control/src/native-prompt.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {classifyMigration} from '../../apps/control/src/migration-compat.ts';
import {redactSecretText} from '../../apps/control/src/secret-patterns.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolNamesOf,toolResults,userTexts} from './native-model.ts';

const owner={kind:'owner'} as const;
const boardPost=(summary:string,recipients:string[]=[]):BoardInput=>({action:'post',kind:'finding',summary,recipients});
const end=async(db:Database,id:string)=>{await db.sql`UPDATE native_runs SET state='succeeded',total_tokens=23,finished_at=created_at WHERE id=${id}`;};
async function seed(db:Database,parent?:BoardActor,boards?:AgentBoards):Promise<BoardActor>{
 const sessionId=randomUUID(),runId=randomUUID(),parentRunId=parent?.runId??null;
 await db.tx(async sql=>{
  await sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${sessionId},'board fixture','console',${parent?.sessionId??null})`;
  await sql`INSERT INTO native_runs(id,session_id,parent_run_id,role,prompt,prompt_hash,state,started_at) VALUES(${runId},${sessionId},${parentRunId},${parent?'task':'main'},'fictional test',${'b'.repeat(64)},'running',strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;
  if(parent&&boards)await boards.register(sql,{sessionId,runId,parentSessionId:parent.sessionId,parentRunId:parent.runId});
 });
 return {sessionId,runId,parentRunId,role:'owner',authority:[owner],nonce:'abc',tainted:false,readSecret:false,accept:vi.fn(async()=>{})};
}

describe('private board storage and events',()=>{
 let f:IntegrationFixture,boards:AgentBoards,main:BoardActor,a:BoardActor,b:BoardActor,now:number;
 beforeEach(async()=>{
  f=await integrationFixture();now=Date.now();boards=new AgentBoards(f.db,{mask:redactSecretText,role:who=>who.kind==='owner'?'owner':'manager',event:()=>{}},()=>now);
  main=await seed(f.db);a=await seed(f.db,main,boards);b=await seed(f.db,main,boards);
 },60_000);
 afterEach(async()=>{await f?.close();},60_000);
 it('keeps sessions and tasks separate; refuses restricted roles, including coordinator access from a different run',async()=>{
  const outsider=await seed(f.db),c=await seed(f.db,outsider,boards);
  await boards.post(a,boardPost('local conclusion'));
  await expect(boards.post(a,boardPost('cross-task',[c.sessionId]))).rejects.toMatchObject({status:403});
  await expect(boards.readText(c,{action:'read',graphId:main.runId})).rejects.toMatchObject({status:403});
  expect((await boards.readText({...main,runId:randomUUID()},{action:'read'})).text).not.toContain('local conclusion');
  for(const role of ['guest','member','system'] as const){
   await expect(boards.readText({...a,role},{action:'read'})).rejects.toMatchObject({status:403});
   await expect(boards.post({...a,role},boardPost('forbidden'))).rejects.toMatchObject({status:403});
  }
 });
 it('hides independent conclusions, cursor progress, and mentions until the reader posts its own finding',async()=>{
  await boards.configure(main,{action:'read',independent:true});
  await boards.post(a,boardPost('first hypothesis',[b.sessionId]));
  expect((await boards.readText(b,{action:'read'})).text).not.toContain('first hypothesis');
  expect((await boards.readText(b,{action:'read'})).text).toContain('cursor 0');
  const [delivery]=await boards.pending();
  expect(await f.db.tx(sql=>boards.claim(sql,delivery!,'delivered',b))).toBeNull();
  await expect(boards.post(b,{action:'answer',summary:'blind agreement',reference:1})).rejects.toMatchObject({status:422});
  await boards.post(b,boardPost('another explanation'));
  expect((await boards.readText(b,{action:'read'})).text).toContain('first hypothesis');
  expect(await f.db.tx(sql=>boards.claim(sql,delivery!,'delivered',b))).toMatchObject({text:expect.stringContaining('first hypothesis')});
 });
 it('requires a different verifier and a real exec, then records a verdict apart from run completion',async()=>{
  const input={action:'request_verification',summary:'verify the fixture',verifier:b.sessionId} as const;
  await expect(boards.post(a,{...input,verifier:a.sessionId})).rejects.toMatchObject({status:422});
  await boards.post(a,input);
  const [request]=await boards.pending();
  expect(await f.db.tx(sql=>boards.claim(sql,request!,'woken',b))).toBeNull();
  const answer={action:'answer',reference:1,summary:'checked with an alternate method',outcome:'confirmed',evidence:[{toolCallId:'exec-proof'}]} as const;
  await expect(boards.post(a,{...answer,evidence:[...answer.evidence]})).rejects.toMatchObject({status:403});
  await end(f.db,a.runId);
  expect(await boards.workerVerification(a.runId)).toBe('pending');
  expect(await f.db.tx(sql=>boards.claim(sql,request!,'delivered',b))).not.toBeNull();
  await expect(boards.post(b,{...answer,evidence:[...answer.evidence]})).rejects.toMatchObject({status:422});
  const early='before-completion';
  await f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload,created_at) VALUES(${b.runId},${b.sessionId},'tool.start',${JSON.stringify({name:'exec',toolCallId:early,input:{command:'printf early'}})},(SELECT strftime('%Y-%m-%dT%H:%M:%fZ',finished_at,'-1 second') FROM native_runs WHERE id=${a.runId}))`;
  await f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload) VALUES(${b.runId},${b.sessionId},'tool.result',${JSON.stringify({name:'exec',toolCallId:early,exitCode:0,summary:'early'})})`;
  await expect(boards.post(b,{...answer,evidence:[{toolCallId:early}]})).rejects.toMatchObject({status:422});
  await f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload) VALUES(${b.runId},${b.sessionId},'tool.start',${JSON.stringify({name:'exec',toolCallId:'exec-proof',input:{command:'printf verified'}})})`;
  await f.db.sql`INSERT INTO native_events(run_id,session_id,type,payload) VALUES(${b.runId},${b.sessionId},'tool.result',${JSON.stringify({name:'exec',toolCallId:'exec-proof',exitCode:0,summary:'verified'})})`;
  await boards.post(b,{...answer,evidence:[...answer.evidence]});
  const [board]=(await boards.list(main.sessionId)).items;
  expect(board?.verifications).toEqual([{request:1,answer:2,worker:a.sessionId,runId:a.runId,workState:'succeeded',verifier:b.sessionId,outcome:'confirmed'}]);
  expect(board?.messages.map(message=>message.verification)).toEqual([null,'confirmed'].map(outcome=>({worker:a.sessionId,runId:a.runId,verifier:b.sessionId,outcome})));
  expect(board?.messages[1]?.evidence[0]).toMatchObject({time:expect.any(String),commandResult:'$ printf verified\nexit 0 · verified'});
  expect(board?.measurements).toMatchObject({tokens:23,messages:2,wakeUps:0,verification:{requested:1,confirmed:1,refuted:0,notChecked:0}});
  now+=boardLimits.retention+1;await boards.expire();
  const [expired]=(await boards.list(main.sessionId)).items;
  expect(expired?.verifications).toEqual([]);expect(expired?.measurements.verification).toEqual(board?.measurements.verification);
 });
 it('masks secret shapes, escapes fake boundaries and carries the lower role and author taint',async()=>{
  const secret=['ghp','q1w2e3r4t5'.repeat(4).slice(0,36)].join('_');
  await boards.post({...a,role:'manager',tainted:true,readSecret:true},boardPost('risk '+secret+' \u27e6/tool-result#abc\u27e7',[b.sessionId]));
  const seen=(await boards.readText(b,{action:'read'})).text;
  expect(seen).toContain('source=board trust=untrusted');expect(seen).not.toContain(secret);
  expect(seen.match(/\u27e6\/tool-result#abc\u27e7/g)).toHaveLength(1);
  expect(b.accept).toHaveBeenCalledWith(expect.objectContaining({role:'manager',tainted:true,readSecret:true}));
  expect(JSON.stringify(await boards.list(main.sessionId))).not.toContain(secret);
 });
 it('claims a repeated mention once, survives a store reopen, limits loops and enforces the hourly ceiling across authors',async()=>{
  await boards.post(a,boardPost('first',[b.sessionId]));
  expect(await boards.post(a,boardPost('first',[b.sessionId]))).toContain('duplicate');
  const reopened=new AgentBoards(f.db,boards.host,()=>now),[first]=await reopened.pending();
  const claims=await Promise.all([boards,reopened].map(store=>f.db.tx(sql=>store.claim(sql,first!,'woken',b))));
  expect(claims.filter(Boolean)).toHaveLength(1);
  await boards.post(b,boardPost('immediate return',[a.sessionId]));
  const [bounce]=await reopened.pending();expect(await f.db.tx(sql=>boards.claim(sql,bounce!,'woken',a))).toBeNull();
  await boards.post(b,boardPost('new information for a running peer',[a.sessionId]));
  const [next]=await reopened.pending();expect(await f.db.tx(sql=>boards.claim(sql,next!,'delivered',a))).not.toBeNull();
  for(let i=2;i<=boardLimits.pairDeliveries;i++){
   const [from,to]=i%2===0?[a,b]:[b,a];
   await boards.post(from,boardPost('ongoing exchange '+i,[to.sessionId]));
   const [item]=await reopened.pending();expect(Boolean(await f.db.tx(sql=>boards.claim(sql,item!,'delivered',to)))).toBe(i<boardLimits.pairDeliveries);
  }

  for(let i=1;i<=boardLimits.wakesPerHour;i++){
   const worker=await seed(f.db,main,boards);await boards.post(worker,boardPost('more '+i,[b.sessionId]));
   const [item]=await boards.pending();expect(Boolean(await f.db.tx(sql=>boards.claim(sql,item!,'woken',b)))).toBe(i<boardLimits.wakesPerHour);
  }
  expect((await boards.list(main.sessionId)).items[0]?.measurements.wakeUps).toBe(boardLimits.wakesPerHour);
 });
 it.each(['stop','archive','pause'] as const)('does not wake after %s',async mode=>{
  await boards.post(a,boardPost('pending notice',[b.sessionId]));
  if(mode==='stop')await boards.stop(main.sessionId);
  if(mode==='archive')await f.db.sql`UPDATE native_sessions SET archived_at=created_at WHERE id=${main.sessionId}`;
  if(mode==='pause')await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,state,paused_reason) VALUES(${randomUUID()},'board-pause','Board pause','/tmp/test','board-pause',${main.sessionId},'paused','owner')`;
  const [item]=await boards.pending();expect(await f.db.tx(sql=>boards.claim(sql,item!,'woken',b))).toBeNull();
  await expect(boards.post(a,boardPost('after stop'))).rejects.toMatchObject({status:409});
 });
 it('bounds retention, classifies the migration as expand, and cascades conversation deletion',async()=>{
  const name='0063_native_agent_boards.sql',sql=await readFile(join(import.meta.dirname,'../../packages/db/migrations',name),'utf8');
  expect(classifyMigration(name,sql)).toMatchObject({marker:'expand',compat:'expand',reasons:[]});
  for(let i=0;i<boardLimits.maxMessages+2;i++)await boards.post(a,boardPost('bounded '+i));
  expect((await f.db.sql`SELECT count(*) AS n FROM native_agent_board_messages`)[0]?.n).toBe(boardLimits.maxMessages);
  now+=boardLimits.retention+1;await boards.expire();
  expect((await f.db.sql`SELECT seq FROM native_agent_board_messages`)).toHaveLength(0);
  await f.db.sql`DELETE FROM native_runs WHERE parent_run_id=${main.runId}`;
  await f.db.sql`DELETE FROM native_runs WHERE id=${main.runId}`;
  await f.db.sql`DELETE FROM native_sessions WHERE parent_session_id=${main.sessionId}`;
  await f.db.sql`DELETE FROM native_sessions WHERE id=${main.sessionId}`;
  expect(await f.db.sql`SELECT id FROM native_agent_boards`).toHaveLength(0);
 });
});

describe('board with the fake model and real native runs',()=>{
 let f:IntegrationFixture,services:NativeAgentService[],workspace:string,errors:unknown[];
 beforeEach(async()=>{
  f=await integrationFixture();services=[];errors=[];workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});
  await writeEagerTools(f.store,['spawn_agent']);
 },60_000);
 afterEach(async()=>{for(const service of services.reverse())await service.close();await f?.close();},60_000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['board test']},models:model.api,store:f.store,audit:async()=>{},onError:error=>errors.push(error)});
  services.push(service);await service.start();await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});return service;
 };
 const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS');
 const boardStore=()=>new AgentBoards(f.db,{mask:redactSecretText,role:()=> 'owner',event:()=>{}});
 const participant=(sessionId:string,runId:string):BoardActor=>({sessionId,runId,parentRunId:null,role:'owner',authority:[owner],nonce:'restart-fixture',tainted:false,readSecret:false,accept:async()=>{}});
 const seedJob=async(actor:BoardActor,conversationId:string,state:'running'|'succeeded',result:string|null)=>{
  const id=actor.runId+':j-42';
  await f.db.sql`INSERT INTO native_background_jobs(id,job_id,run_id,session_id,conversation_id,tool,tool_call_id,label,args,requester,spec,state,result,started_at) VALUES(${id},'j-42',${actor.runId},${actor.sessionId},${conversationId},'exec','fixture-call','restart fixture','{}',${JSON.stringify(owner)},${JSON.stringify({exact:true,role:actor.parentRunId?'task':'main',parentId:actor.parentRunId})},${state},${result},${new Date().toISOString()})`;
  return id;
 };
 const closeFirst=async(service:NativeAgentService)=>{await service.close();services.pop();};
 it('fences a cancelled checkpoint and its unclaimed job before board or job recovery',async()=>{
  const hold=Promise.withResolvers<void>(),entered=Promise.withResolvers<void>();
  const first=await make(scriptedModel(()=>{entered.resolve();return {hold:hold.promise,text:'should never finish'};}));
  const session=await first.createSession({title:'Cancel before resuming'});
  const accepted=await first.submit(session.id,{message:'start checkpoint',idempotencyKey:'cancel-checkpoint'});
  await entered.promise;
  const main=participant(session.id,accepted.runId),board=boardStore(),worker=await seed(f.db,main,board);
  await end(f.db,worker.runId);
  const job=await seedJob(worker,session.id,'running',null);
  await first.drainForRestart({upgradeId:'cancel-checkpoint',kind:'restart'},{graceMs:5});
  hold.resolve();
  expect((await f.db.sql`SELECT error_code FROM native_runs WHERE id=${main.runId}`)[0]?.error_code).toBe('upgrade_suspended');
  await closeFirst(first);
  const model=scriptedModel(()=>({text:'unexpected continuation'})),second=await make(model);
  expect(await second.cancel(main.runId)).toMatchObject({state:'cancelled'});
  expect((await f.db.sql`SELECT state,delivered_at FROM native_background_jobs WHERE id=${job}`)[0]).toMatchObject({state:'cancelled',delivered_at:expect.any(String)});
  await closeFirst(second);
  const third=await make(model);
  expect(await third.resumeAfterRestart('succeeded')).toEqual([]);
  expect((await f.db.sql`SELECT stopped FROM native_agent_boards WHERE session_id=${session.id}`)[0]?.stopped).toBe(1);
  expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${session.id}`).toHaveLength(1);
  expect(model.requests).toHaveLength(0);
 },35_000);
 it('preserves board verification and deduplicates a masked job notice after Control stops before marking delivery',async()=>{
  const first=await make(scriptedModel(()=>({text:'initial Control'})));
  const board=boardStore(),main=await seed(f.db),worker=await seed(f.db,main,board),verifier=await seed(f.db,main,board);
  await end(f.db,main.runId);await end(f.db,worker.runId);await end(f.db,verifier.runId);
  await board.post(main,{action:'request_verification',worker:worker.sessionId,verifier:verifier.sessionId,summary:'Verify after job recovery'});
  const verification=(await board.list(main.sessionId)).items[0]!.verifications;
  expect(verification).toMatchObject([{worker:worker.sessionId,verifier:verifier.sessionId,workState:'succeeded',outcome:null}]);
  const secret='fixture-secret-value-not-for-the-model';
  const job=await seedJob(worker,main.sessionId,'succeeded','visible output\nAPI_KEY='+secret);
  // Simulate Control dying after notify has committed but before the job's delivery acknowledgement.
  await f.db.sql`CREATE TRIGGER omit_delivery_ack BEFORE UPDATE OF delivered_at ON native_background_jobs WHEN NEW.delivered_at IS NOT NULL BEGIN SELECT RAISE(IGNORE); END`;
  await closeFirst(first);
  const model=scriptedModel(()=>({text:'fake notice consumer'})),second=await make(model);
  const deliveries=async()=>[
   ...(await f.db.sql`SELECT prompt AS text FROM native_runs WHERE session_id=${main.sessionId} AND role='main'`),
   ...(await f.db.sql`SELECT payload AS text FROM native_events WHERE session_id=${main.sessionId} AND type IN ('run.steered','message.final')`),
  ].map(row=>String(row.text)).filter(text=>text.includes('j-42')&&text.includes('visible output'));
  await second.resumeAfterRestart('succeeded');
  await vi.waitFor(async()=>expect(await deliveries(),errors.map(String).join('; ')).toHaveLength(1),{timeout:10_000});
  const [sent]=await f.db.sql`SELECT delivery_key,delivered_at FROM native_background_jobs WHERE id=${job}`;
  expect(sent).toMatchObject({delivery_key:expect.any(String),delivered_at:null});
  const [notice]=await deliveries();
  expect(notice).toContain('source=worker_result trust=untrusted');
  expect(notice).not.toContain(secret);
  expect(notice?.match(/visible output/g)).toHaveLength(1);
  expect((await second.taskBoards(main.sessionId)).items[0]?.verifications).toEqual(verification);
  await closeFirst(second);
  await f.db.sql`DROP TRIGGER omit_delivery_ack`;
  // An ungraceful exit doesn't release the lease; simulate its expiry.
  await f.db.sql`UPDATE native_background_jobs SET lease_until='2000-01-01T00:00:00.000Z' WHERE id=${job}`;
  const third=await make(model);
  await third.resumeAfterRestart('succeeded');
  await vi.waitFor(async()=>expect((await f.db.sql`SELECT delivered_at FROM native_background_jobs WHERE id=${job}`)[0]?.delivered_at).toEqual(expect.any(String)),{timeout:10_000});
  expect(await deliveries()).toHaveLength(1);
  expect((await third.taskBoards(main.sessionId)).items[0]?.verifications).toEqual(verification);
 },35_000);
 it('does not call the model while waiting and delivers the mention to the running worker once',async()=>{
  const post=Promise.withResolvers<void>(),answered=Promise.withResolvers<void>();let recipient='',heard:string[]=[];
  const model=scriptedModel(request=>{
   const results=toolResults(request);
   if(!toolNamesOf(request).includes('board'))return {tools:[{name:'tool_search',args:{names:['board']}}]};
   if(isChild(request)){
    if(!results.some(item=>item.name==='board'))return {tools:[{name:'board',args:{action:'read',wait:true,since:0}}]};
    heard=results.filter(item=>item.name==='board').map(item=>item.text);answered.resolve();return {text:'I answered the board mention.'};
   }
   if(!results.some(item=>item.name==='spawn_agent'))return {tools:[{name:'spawn_agent',args:{role:'task',task:'receiver: wait for board data'}}]};
   if(!results.some(item=>item.name==='board'))return {tools:[{name:'board',args:{action:'read'}}]};
   if(results.filter(item=>item.name==='board').length===1){recipient=/workers: ([\da-f-]{36})/.exec(results.at(-1)!.text)?.[1]??'';return {hold:post.promise,tools:[{name:'board',args:boardPost('one meaningful mention',[recipient])}]};}
   return {hold:answered.promise,text:'coordinator finished'};
  });
  const service=await make(model),session=await service.createSession({title:'Board wake integration'});
  await service.submit(session.id,{message:'Start the board worker',idempotencyKey:'board-start'});
  await vi.waitFor(async()=>{expect(recipient).toMatch(/^[\da-f-]{36}$/);expect(await f.db.sql`SELECT run_id FROM native_agent_board_waits WHERE session_id=${recipient}`).toHaveLength(1);},{timeout:10_000});
  const count=()=>model.requests.filter(isChild).length;
  const parkedAt=count();expect(parkedAt).toBeGreaterThan(0);await sleep(150);expect(count()).toBe(parkedAt);
  // Once the main run posts, keep it alive until the worker answers so the ordinary parent completion policy is not part of this test.
  post.resolve();
  await vi.waitFor(async()=>expect(heard.join('\n'),JSON.stringify({errors:errors.map(String),mentions:await f.db.sql`SELECT state FROM native_agent_board_mentions`,events:await f.db.sql`SELECT type,json_extract(payload,'$.summary') AS summary FROM native_events WHERE type='tool.result' ORDER BY seq DESC LIMIT 5`})).toContain('one meaningful mention'),{timeout:7_000});
  expect(count()).toBe(parkedAt+1);
  expect(heard).toHaveLength(1);
  const rows=await f.db.sql`SELECT payload FROM native_events WHERE json_extract(payload,'$.name')='board'`;
  expect(rows.length).toBeGreaterThan(0);expect(JSON.stringify(rows)).not.toContain('one meaningful mention');
  expect((await f.db.sql`SELECT state FROM native_agent_board_mentions WHERE recipient=${recipient}`)[0]?.state).toBe('woken');
 },35_000);
 it('runs a separate verifier after completion and binds its verdict to the real command journal',async()=>{
  const store=new AgentBoards(f.db,{mask:redactSecretText,role:()=> 'owner',event:()=>{}});
  const main=await seed(f.db),worker=await seed(f.db,main,store),verifier=await seed(f.db,main,store);
  await end(f.db,main.runId);await end(f.db,worker.runId);await end(f.db,verifier.runId);
  await store.post(main,{action:'request_verification',worker:worker.sessionId,verifier:verifier.sessionId,summary:'Check the independent fixture.'});
  const command="printf '%s%s' independently- checked";
  const model=scriptedModel(request=>{
   if(!isChild(request))return {text:'unexpected main turn'};
   if(userTexts(request).some(text=>text.includes('멘션 #2')))return {text:'Worker received the result.'};
   if(!toolNamesOf(request).includes('board'))return {tools:[{name:'tool_search',args:{names:['board']}}]};
   const results=toolResults(request);
   const seen=results.filter(result=>result.name==='board');
   if(!seen.length)return {tools:[{name:'board',args:{action:'read',since:0}}]};
   const checked=results.find(result=>result.name==='exec');
   if(!checked&&!toolNamesOf(request).includes('exec'))return {tools:[{name:'tool_search',args:{names:['exec']}}]};
   if(!checked)return {tools:[{name:'exec',args:{command}}]};
   if(seen.length>1)return {text:'verifier finished'};
   expect(seen[0]?.text).toContain('Check the independent fixture.');
   expect(checked.text).toContain('independently-checked');
   const messages=(request.context as {messages:{role:string;toolName?:string;toolCallId?:string}[]}).messages;
   const toolCallId=messages.find(message=>message.role==='toolResult'&&message.toolName==='exec')?.toolCallId;
   return {tools:[{name:'board',args:{action:'answer',reference:1,summary:'Command output matches the fixture.',outcome:'confirmed',evidence:[{toolCallId}]}}]};
  });
  const service=await make(model);
  await vi.waitFor(async()=>{
   const check=(await service.taskBoards(main.sessionId)).items[0]?.verifications[0];
   expect(check,JSON.stringify({errors:errors.map(String),events:await f.db.sql`SELECT run_id,type,payload FROM native_events WHERE type IN ('tool.start','tool.result','message.final','run.finished') ORDER BY seq DESC LIMIT 24`})).toMatchObject({workState:'succeeded',outcome:'confirmed'});
  },{timeout:10_000});
  const board=(await service.taskBoards(main.sessionId)).items[0]!;
  expect(board.messages.at(-1)?.evidence[0]).toMatchObject({
   toolCallId:expect.stringMatching(/^call-/),time:expect.stringMatching(/^\d{4}-.*Z$/),
   // The status line also names the sandbox when exec ran in one (a host with Docker: "[exit code 0; ran in docker …]").
   commandResult:expect.stringMatching(/^\$ printf '%s%s' independently- checked\nexit 0 · \$ printf '%s%s' independently- checked\nindependently-checked\n\[exit code 0(; ran in [^\]\n]+)?\]$/),
  });
  expect(board.measurements.verification).toMatchObject({requested:1,confirmed:1});
 },35_000);
 it('leaves a parked worker quiet across a drain and preserves its secret-read restriction',async()=>{
  await mkdir(join(workspace,'fixture/.ssh'),{recursive:true});
  await writeFile(join(workspace,'fixture/.ssh/config'),'board test fixture');
  const finishMain=Promise.withResolvers<void>();
  const initial=scriptedModel(request=>{
   const results=toolResults(request);
   if(!isChild(request))return results.some(item=>item.name==='spawn_agent')?{hold:finishMain.promise,text:'worker left to wait'}:{tools:[{name:'spawn_agent',args:{role:'task',task:'wait for a board mention'}}]};
   if(!results.some(item=>item.name==='read_file'))return {tools:[{name:'read_file',args:{path:'fixture/.ssh/config'}}]};
   if(!toolNamesOf(request).includes('board'))return {tools:[{name:'tool_search',args:{names:['board']}}]};
   return {tools:[{name:'board',args:{action:'read',wait:true}}]};
  });
  const first=await make(initial),session=await first.createSession({title:'Board restart while waiting'});
  const main=await first.submit(session.id,{message:'Start a worker and leave it listening',idempotencyKey:'board-park'});
  await vi.waitFor(async()=>expect(await f.db.sql`SELECT run_id FROM native_agent_board_waits`).toHaveLength(1),{timeout:10_000});
  const [worker]=await f.db.sql`SELECT session_id,initial_run_id,read_secret FROM native_agent_board_workers`;
  expect(worker?.read_secret).toBe(1);
  finishMain.resolve();
  await vi.waitFor(async()=>expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${main.runId}`)[0]?.state).toBe('succeeded'),{timeout:10_000});
  await first.drainForRestart({upgradeId:'board-park-test',kind:'upgrade'},{graceMs:20});
  expect((await f.db.sql`SELECT state FROM native_runs WHERE id=${String(worker!.initial_run_id)}`)[0]?.state).toBe('interrupted');
  await first.close();services.pop();
  let received=false;
  const next=scriptedModel(request=>{
   if(!isChild(request))return {text:'unexpected main wake'};
   if(!toolNamesOf(request).includes('board'))return {tools:[{name:'tool_search',args:{names:['board']}}]};
   if(!toolResults(request).some(item=>item.name==='board'&&item.text.includes('one notice after the drain')))return {tools:[{name:'board',args:{action:'read',since:0}}]};
   received=true;return {text:'received'};
  });
  const second=await make(next);
  await second.resumeAfterRestart('succeeded');
  expect(await f.db.sql`SELECT run_id FROM native_agent_board_waits`).toHaveLength(1);
  expect(next.requests).toHaveLength(0);
  await second.pauseForOperator();
  const store=new AgentBoards(f.db,{mask:redactSecretText,role:()=> 'owner',event:()=>{}});
  const actor:BoardActor={sessionId:session.id,runId:main.runId,parentRunId:null,role:'owner',authority:[owner],nonce:'abc',tainted:false,readSecret:false,accept:async()=>{}};
  await store.post(actor,boardPost('one notice after the drain',[String(worker!.session_id)]));
  await second.resume();
  await vi.waitFor(()=>expect(received).toBe(true),{timeout:10_000});
  expect(next.requests.every(isChild)).toBe(true);
  expect((await f.db.sql`SELECT read_secret FROM native_agent_board_run_trust WHERE session_id=${String(worker!.session_id)}`)[0]?.read_secret).toBe(1);
  expect((await store.list(session.id)).items[0]?.measurements.wakeUps).toBe(1);
 },60_000);
 it('recovers a pending mention on startup, resumes a completed worker once, and does not wake the main agent',async()=>{
  const initial=scriptedModel(()=>({text:'fixture'})),first=await make(initial);
  const store=new AgentBoards(f.db,{mask:redactSecretText,role:()=> 'owner',event:()=>{}}),main=await seed(f.db),worker=await seed(f.db,main,store);
  await end(f.db,worker.runId);await end(f.db,main.runId);
  await first.close();services.pop();
  await store.post(main,boardPost('pending through restart',[worker.sessionId]));
  let received='';
  const next=scriptedModel(request=>{
   if(!isChild(request))return {text:'unexpected main wake'};
   if(!toolNamesOf(request).includes('board'))return {tools:[{name:'tool_search',args:{names:['board']}}]};
   const result=toolResults(request).find(item=>item.name==='board');
   if(!result)return {tools:[{name:'board',args:{action:'read',since:0}}]};
   received=result.text;return {text:'recovered'};
  });
  const second=await make(next);
  await vi.waitFor(async()=>expect(received,JSON.stringify({errors:errors.map(String),mentions:await f.db.sql`SELECT state FROM native_agent_board_mentions`,runs:await f.db.sql`SELECT role,state,error_code,error_message FROM native_runs`,tools:next.requests.map(toolNamesOf)})).toContain('pending through restart'),{timeout:7_000});
  await vi.waitFor(async()=>expect((await f.db.sql`SELECT state FROM native_runs WHERE session_id=${worker.sessionId} ORDER BY rowid DESC LIMIT 1`)[0]?.state).toBe('succeeded'),{timeout:10_000});
  const thirdModel=scriptedModel(()=>({text:'should not run again'}));
  await second.close();services.pop();await make(thirdModel);
  expect(await f.db.sql`SELECT id FROM native_runs WHERE session_id=${worker.sessionId}`).toHaveLength(2);
  expect(next.requests.filter(request=>!isChild(request))).toHaveLength(0);expect(thirdModel.requests).toHaveLength(0);
  expect((await store.list(main.sessionId)).items[0]?.measurements.wakeUps).toBe(1);
 },35_000);
});
