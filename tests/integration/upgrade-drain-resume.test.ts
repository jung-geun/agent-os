import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

/** An upgrade drains the agent before the restart and the restarted Control continues the work it stopped. */
describe('upgrade drain and resume',()=>{
 let f:IntegrationFixture;
 const agents:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{for(const agent of agents.splice(0))await agent.close().catch(()=>undefined);await f.close();},60000);
 const make=async(model:ReturnType<typeof scriptedModel>)=>{
  const agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  agents.push(agent);
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 };
 const until=async(check:()=>boolean|Promise<boolean>,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,20));}throw new Error('timed out waiting for '+what);};
 const runs=async(sessionId:string)=>(await f.db.sql`SELECT id,state,error_code,prompt FROM native_runs WHERE session_id=${sessionId} AND role='main' ORDER BY created_at,rowid`).map(row=>({id:String(row.id),state:String(row.state),errorCode:row.error_code===null?null:String(row.error_code),prompt:String(row.prompt)}));

 it('stops a working run at a safe point, queues new messages, and continues both once after the restart',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const before=scriptedModel((_request,call)=>call===0?{hold:gate,tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'끝냈습니다'});
  const first=await make(before);
  const session=await first.createSession({title:'긴 작업'});
  const {runId}=await first.submit(session.id,{message:'긴 작업을 해 줘',idempotencyKey:'k1'});
  await until(()=>before.requests.length>0,'first model request');
  const progress:string[]=[];
  const drained=first.drainForRestart({upgradeId:'11111111-2222-3333-4444-555555555555',kind:'upgrade'},{graceMs:10_000,progress:text=>progress.push(text)});
  // A message sent during the drain is queued, not steered into the stopping run.
  const queued=await first.submit(session.id,{message:'끝나면 이것도 해 줘',idempotencyKey:'k2'});
  release();
  const result=await drained;
  expect(result).toMatchObject({suspended:1,queued:1});
  expect(progress[0]).toContain('정리 중');
  // The tool call of the held turn finished; the run stopped before asking the model again.
  expect(before.requests).toHaveLength(1);
  expect(await runs(session.id)).toEqual([
   expect.objectContaining({id:runId,state:'interrupted',errorCode:'upgrade_suspended'}),
   expect.objectContaining({id:queued.runId,state:'queued'}),
  ]);
  await first.close();agents.splice(0);

  const after=scriptedModel(()=>({text:'이어서 끝냈습니다'}));
  const second=await make(after);
  expect(second.pendingUpgrade()).toEqual({upgradeId:'11111111-2222-3333-4444-555555555555',kind:'upgrade'});
  // Nothing starts before the stopped work is resumed, and the queued message is still waiting.
  await new Promise(resolve=>setTimeout(resolve,200));
  expect(after.requests).toHaveLength(0);
  const resumed=await second.resumeAfterRestart('succeeded');
  expect(resumed).toHaveLength(1);
  await until(async()=>(await runs(session.id)).every(run=>run.state!=='queued'&&run.state!=='running'),'resumed and queued runs');
  const list=await runs(session.id);
  // The continuation comes first, then the message that waited.
  expect(list.map(run=>run.state)).toEqual(['interrupted','succeeded','succeeded']);
  expect(list[1]!.prompt).toMatch(/^\[AgentOS\] 업그레이드\(11111111, 결과: 성공\)/);
  expect(list[2]!.id).toBe(queued.runId);
  expect(userTexts(after.requests[0]!).join('\n')).toContain('[AgentOS]');
  // Consumed once.
  expect(await second.resumeAfterRestart('succeeded')).toEqual([]);
  expect(second.pendingUpgrade()).toBeNull();
 },60000);

 it('a stop without a drain (crash) keeps today\'s interrupted state and resumes nothing',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const before=scriptedModel(()=>({hold:gate,text:'never'}));
  const first=await make(before);
  const session=await first.createSession({title:'x'});
  await first.submit(session.id,{message:'작업',idempotencyKey:'k1'});
  await until(()=>before.requests.length>0,'request');
  const closing=first.close();release();await closing;agents.splice(0);
  const second=await make(scriptedModel(()=>({text:'unused'})));
  expect(second.pendingUpgrade()).toBeNull();
  const [run]=await runs(session.id);
  expect(run).toMatchObject({state:'interrupted',errorCode:'restart_interrupted'});
 },60000);

 it('when the runner cannot start, the drained work continues at once',async()=>{
  let release!:()=>void;const gate=new Promise<void>(resolve=>{release=resolve;});
  const model=scriptedModel((_request,call)=>call===0?{hold:gate,tools:[{name:'list_dir',args:{path:'.'}}]}:{text:'다시 이어서 끝'});
  const agent=await make(model);
  const session=await agent.createSession({title:'y'});
  await agent.submit(session.id,{message:'작업',idempotencyKey:'k1'});
  await until(()=>model.requests.length>0,'request');
  const drained=agent.drainForRestart({upgradeId:'aaaaaaaa-0000-0000-0000-000000000000',kind:'revert'},{graceMs:10_000});
  release();await drained;
  await agent.cancelDrain();
  await until(async()=>(await runs(session.id)).some(run=>run.state==='succeeded'),'continuation');
  const list=await runs(session.id);
  expect(list[1]!.prompt).toContain('업그레이드 되돌리기');
  expect(list[1]!.prompt).toContain('시작되지 않음');
 },60000);
});
