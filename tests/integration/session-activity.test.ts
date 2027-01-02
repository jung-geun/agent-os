import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {NativeSessionActivity,waitInOutput,type NativeActivityItem} from '@agent-os/contracts/session-activity';
import {CliTasks} from '@agent-os/contracts/cli-models';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {AutomationService} from '../../apps/control/src/automation.ts';
import {automationTools} from '../../apps/control/src/automation-tools.ts';
import {readTasks} from '../../apps/control/src/cli-task-routes.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {jobWait,outputTail,stepText} from '../../apps/control/src/session-activity.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,toolResults,type Turn} from './native-model.ts';

/** GET …/sessions/:id/activity (session-activity.ts): what a conversation runs and waits for, read from the stores that were there. */
const hidden=['ghp','A1b2C3d4E5'.repeat(4).slice(0,36)].join('_');

describe('what a job waits for',()=>{
 it('is read from the last line of its output only',()=>{
  expect(waitInOutput('동기화 완료\n[neo-run] 다른 작업이 끝나기를 기다립니다\n')).toBe('[neo-run] 다른 작업이 끝나기를 기다립니다');
  expect(waitInOutput('빈 자리를 기다리는 중 (2번째)')).toBe('빈 자리를 기다리는 중 (2번째)');
  expect(waitInOutput('Blocking waiting for file lock on build directory')).toContain('file lock');
  expect(waitInOutput('Waiting for a free runner slot')).toContain('slot');
  // It went on: nothing waits any more. Ordinary output that only mentions waiting is not a slot.
  expect(waitInOutput('[neo-run] 다른 작업이 끝나기를 기다립니다\n RUN  v4.1.0')).toBeNull();
  for(const text of ['',null,undefined,'waiting for server to start','테스트 12개 통과','queued 3 requests'])expect(waitInOutput(text)).toBeNull();
 });
 it('prefers the local admission queue, in Korean, and shows the masked end of the output without terminal codes',()=>{
  expect(jobWait({note:'Waiting: local heavy-command slots occupied',output:null})).toContain('무거운 명령 자리');
  expect(jobWait({note:'Waiting: local CPU or memory pressure',output:'x'})).toContain('CPU·메모리');
  expect(jobWait({queued:true,output:null})).toContain('자리');
  expect(jobWait({note:'정한 시간이 되어 멈춤',output:'일하는 중'})).toBeNull();
  const tail=outputTail('첫 줄\n'.repeat(40)+'\u001b[32mok\u001b[0m\n10%\r50%\r100%\nkey '+hidden+'\n')!;
  expect(tail.split('\n')).toHaveLength(12);
  expect(tail).toContain('\nok\n100%\n');
  expect(tail).not.toContain(hidden);
  expect(tail).not.toContain('\u001b');
  expect(outputTail('')).toBeNull();
  expect(outputTail(null)).toBeNull();
  expect(stepText({name:'exec',input:{command:'pnpm test\n --run'}})).toBe('exec · pnpm test --run');
  expect(stepText({name:'exec',input:{command:hidden}})).not.toContain(hidden);
 });
});

describe('activity of a conversation',()=>{
 let f:IntegrationFixture,workspace:string,agent:NativeAgentService|undefined;
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60_000);
 afterEach(async()=>{await agent?.close();agent=undefined;await f?.close();},60_000);
 async function make(model:ReturnType<typeof scriptedModel>){
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return agent;
 }
 const read=async(id:string)=>NativeSessionActivity.parse(await agent!.sessionActivity(id)).items;
 async function until(id:string,check:(items:NativeActivityItem[])=>boolean){
  let items:NativeActivityItem[]=[];
  for(let left=400;left;left--){
   items=await read(id);
   if(check(items))break;
   await new Promise(resolve=>setTimeout(resolve,50));
  }
  expect(check(items),JSON.stringify(items,null,1)).toBe(true);
  return items;
 }

 it('shows a real background command waiting for a slot with its output, on the web and in the TUI, and stops it through the route that was there',async()=>{
  const command='echo "[neo-run] 다른 작업이 끝나기를 기다립니다"; sleep 60';
  const service=await make(scriptedModel((_request,call):Turn=>call===0?{tools:[{name:'exec',args:{command,background:true}}]}:{text:'시작했습니다.'}));
  const {id}=await service.createSession({title:'진행'}),{runId}=await service.submit(id,{message:'돌려 줘',idempotencyKey:randomUUID()});
  await service.completion(runId,AbortSignal.timeout(20_000));
  // Its run is over; the command goes on.
  const items=await until(id,list=>list.length===1&&list[0]!.kind==='job'&&list[0]!.waitsFor!==null),job=items[0]!;
  expect(job).toMatchObject({kind:'job',state:'waiting',waitsFor:'[neo-run] 다른 작업이 끝나기를 기다립니다',output:'[neo-run] 다른 작업이 끝나기를 기다립니다',runId,stoppable:true,host:null});
  expect(job.label).toContain('sleep 60');
  expect(Date.parse(job.startedAt!)).toBeLessThanOrEqual(Date.now());
  const task=CliTasks.parse(await readTasks({agent:service},id)).items.find(item=>item.id===job.id);
  expect(task).toMatchObject({state:'running',waitsFor:job.waitsFor,output:job.output});
  // Another conversation sees none of it.
  expect(await read((await service.createSession({})).id)).toEqual([]);
  expect(await service.stopJob(id,{runId,jobId:job.jobId})).toEqual({stopped:true});
  await until(id,list=>!list.some(item=>item.kind==='job'));
 },60_000);

 it('shows the question a run waits for as a card, and the run as waiting',async()=>{
  const service=await make(scriptedModel((request):Turn=>toolResults(request).length?{text:'끝'}:{tools:[{name:'ask_user',args:{question:'어느 쪽으로 할까요?',kind:'single',options:[{label:'가'},{label:'나'}]}}]}));
  const {id}=await service.createSession({}),{runId}=await service.submit(id,{message:'물어봐',idempotencyKey:randomUUID()});
  const items=await until(id,list=>list.some(item=>item.kind==='card')&&list.some(item=>item.kind==='run'&&item.state==='waiting'));
  expect(items.find(item=>item.kind==='card')).toMatchObject({label:'어느 쪽으로 할까요?',state:'waiting',waitsFor:'답을 기다립니다.',stoppable:false});
  expect(items.find(item=>item.kind==='run')).toMatchObject({runId,stoppable:true,sessionId:null});
  expect(items.find(item=>item.kind==='run')!.waitsFor).toContain('답을 기다립니다');
  await service.cancel(runId);
  // The question of a cancelled run stays open (a later answer starts a new run), so its card stays listed.
  const left=await until(id,list=>!list.some(item=>item.kind==='run'));
  expect(left.map(item=>item.kind)).toEqual(['card']);
 },60_000);

 it('refuses an unknown conversation, and no agent reaches the new routes',async()=>{
  const service=await make(scriptedModel(()=>({text:'끝'})));
  await expect(service.sessionActivity(randomUUID())).rejects.toMatchObject({code:'not_found'});
  expect(agentRoutePolicy('GET','/api/native-agent/sessions/:id/activity')).toBe('deny');
  expect(agentRoutePolicy('POST','/api/cli/sessions/:id/background/stop')).toBe('deny');
 },60_000);

 it('knows which automations a conversation made, also after a restart, and those of before the record from their approval card',async()=>{
  const service=await make(scriptedModel(()=>({text:'끝'}))),{id}=await service.createSession({}),other=(await service.createSession({})).id;
  const {runId}=await service.submit(id,{message:'시작',idempotencyKey:randomUUID()});
  await service.completion(runId,AbortSignal.timeout(20_000));
  const open=()=>new AutomationService({store:f.store,liveRoot:f.config.home,agent:service,timers:false});
  let automations=open();
  await automations.start();
  service.automationApprovals=automations;
  const run={authority:()=>({requester:{kind:'owner'}}),runId,sessionId:id} as unknown as Parameters<typeof automationTools>[1];
  const save=automationTools(automations,run,request=>service.showAutomationApproval(request)).find(tool=>tool.name==='automation_save')!;
  await save.execute('c1',{name:'매일 정리',trigger:'cron',cron:'0 9 * * *',action:'agent',prompt:'정리해 줘'} as never);
  await save.execute('c2',{name:'백업',enabled:true,trigger:'cron',cron:'@daily',action:'command',command:'printf ok'} as never);
  await automations.create({name:'소유자 훅',trigger:{type:'event',event:'run.finished'},action:{type:'notify',message:'x'}},'owner');
  const idOf=(name:string)=>automations.list().items.find(item=>item.name===name)!.id,mine=[idOf('매일 정리'),idOf('백업')].sort();
  expect(automations.madeIn(id).sort()).toEqual(mine);
  expect(automations.madeIn(other)).toEqual([]);
  // Each approval is a card of this conversation: an agent action asks as a command does (#86).
  expect((await read(id)).map(item=>[item.kind,item.waitsFor])).toEqual([['card','자동화 승인을 기다립니다.'],['card','자동화 승인을 기다립니다.']]);
  expect((await service.automationsAskedIn(id)).sort()).toEqual(mine);
  expect(await service.automationsAskedIn(other)).toEqual([]);
  await automations.close();
  automations=open();
  await automations.start();
  expect(automations.madeIn(id).sort()).toEqual(mine);
  await automations.remove(idOf('매일 정리'));
  expect(automations.madeIn(id)).toHaveLength(1);
  expect(JSON.parse((await f.store.get('automation-origins.json'))!)).toEqual({[idOf('백업')]:id});
  await automations.close();
 },60_000);
});
