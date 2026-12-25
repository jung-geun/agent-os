import {heavySlots} from '../../apps/control/src/exec-load.ts';
import {hostProfile,machineProfile} from '../../apps/control/src/machine-profile.ts';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {appendEvent} from '@agent-os/db';
import {NativeAgentService,nativeLimits} from '../../apps/control/src/native-agent.ts';
import {agentLimitRanges,agentLimitSettingRows,agentLimitsFile,defaultAgentLimits,paneSettingsFile,parseAgentLimits,readAgentLimits,slotFree} from '../../apps/control/src/native-limits.ts';
import {listPanes,paneIdOf,paneState,paneTool,type PaneCaller,type PaneHost,type PaneTerminal} from '../../apps/control/src/native-panes.ts';
import {builtinSkills,installSkillWorkshop,SkillWorkshop} from '../../apps/control/src/skill-workshop.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,userTexts,type Turn} from './native-model.ts';

const waitFor=async(check:()=>Promise<boolean>|boolean,ms=15_000)=>{
 const end=Date.now()+ms;
 while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,40));}
 throw new Error('condition not met in '+ms+' ms');
};

describe('agent.limits (native-limits.ts)',()=>{
 it('uses machine defaults and keeps every number inside its safe cap',async()=>{
  const large={childrenPerRun:64,activeAgents:64,concurrentMainRuns:8,perAccount:12,backgroundJobs:6},small={childrenPerRun:12,activeAgents:64,concurrentMainRuns:4,perAccount:12,backgroundJobs:2};
  expect(machineProfile(8*1024**3)).toMatchObject({...small,browserIdleMs:120000,outputWorkerIdleMs:1000});
  expect(machineProfile(8*1024**3+1)).toMatchObject({...large,browserIdleMs:600000,outputWorkerIdleMs:5000});
  expect(defaultAgentLimits).toEqual({...hostProfile.small?small:large,heavyCommandSlots:heavySlots()});
  expect(nativeLimits).toMatchObject({maxChildrenPerRun:defaultAgentLimits.childrenPerRun,maxActiveAgents:defaultAgentLimits.activeAgents,maxConcurrentMainRuns:defaultAgentLimits.concurrentMainRuns});
  const files=new Map<string,string>(),store={get:async(name:string)=>files.get(name),set:async(name:string,value:string)=>{files.set(name,value);}};
  expect(await readAgentLimits(store)).toEqual(defaultAgentLimits);
  // A number out of range in the file falls back to its default; the others are kept.
  files.set(agentLimitsFile,JSON.stringify({activeAgents:100,childrenPerRun:9999,heavyCommandSlots:7}));
  expect(await readAgentLimits(store)).toEqual({...defaultAgentLimits,activeAgents:100,heavyCommandSlots:7});
  expect(parseAgentLimits({childrenPerRun:'128',perAccount:null},defaultAgentLimits)).toEqual({...defaultAgentLimits,childrenPerRun:128});
  expect(()=>parseAgentLimits({activeAgents:agentLimitRanges.activeAgents.max+1},defaultAgentLimits)).toThrow(/안전 상한/);
  expect(()=>parseAgentLimits({nope:1},defaultAgentLimits)).toThrow(/없는 항목/);
  // By key, not by position: other rows (agent.detachedChildren, 0.1.44) sit in the same list.
  const rows=agentLimitSettingRows(store),limits=rows.find(row=>row.key==='agent.limits'),confirm=rows.find(row=>row.key==='agent.paneConfirm');
  expect(limits).toMatchObject({key:'agent.limits',who:'owner'});
  expect(confirm).toMatchObject({key:'agent.paneConfirm',who:'owner'});
  await limits!.write(await limits!.parse({concurrentMainRuns:12}));
  expect((await readAgentLimits(store)).concurrentMainRuns).toBe(12);
  // A slot: fewer children run than activeAgents, and the account has room.
  expect(slotFree({running:defaultAgentLimits.activeAgents-1,limits:defaultAgentLimits})).toBe(true);
  expect(slotFree({running:defaultAgentLimits.activeAgents,limits:defaultAgentLimits})).toBe(false);
  expect(slotFree({running:1,limits:defaultAgentLimits,accountRunning:defaultAgentLimits.perAccount})).toBe(false);
 });
});

describe('agent limits and the waiting room in a running service',()=>{
 let f:IntegrationFixture,workspace:string;
 const services:NativeAgentService[]=[];
 beforeEach(async()=>{f=await integrationFixture();workspace=join(f.config.home,'native-workspace');await mkdir(workspace,{recursive:true});},60000);
 afterEach(async()=>{for(const service of services.splice(0))await service.close();await f?.close();},60000);
 async function make(decide:Parameters<typeof scriptedModel>[0],options:{childWaitNoticeMs?:number}={}){
  const model=scriptedModel(decide);
  const service=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,...options,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  // The shipped skills are searchable as in production (skill_read comes with the workshop).
  installSkillWorkshop(service,new SkillWorkshop({db:f.db,store:f.store,agent:service as unknown as ConstructorParameters<typeof SkillWorkshop>[0]['agent']}));
  services.push(service);await service.start();
  await service.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {service,model};
 }
 const isChild=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>systemPromptOf(request).includes('agent started by AgentOS Agent');
 const firstUser=(request:Parameters<Parameters<typeof scriptedModel>[0]>[0])=>userTexts(request)[0]??'';

 it.each(['activeAgents','perAccount'] as const)('queues children past %s instead of refusing them and starts them as slots free; refuses past childrenPerRun',async limit=>{
  await f.store.set(agentLimitsFile,JSON.stringify({activeAgents:limit==='activeAgents'?2:64,perAccount:limit==='perAccount'?2:12,childrenPerRun:4}));
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});
  const {service}=await make((request):Turn=>{
   if(isChild(request))return {hold,text:'child finished'};
   const results=toolResults(request);
   if(!results.length)return {tools:Array.from({length:5},(_,index)=>({name:'spawn_agent',args:{role:'task',task:'part '+index}}))};
   const ids=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
   if(!results.some(item=>item.name==='wait_agent'))return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:30000}}]};
   return {text:'all collected'};
  });
  expect(await service.reloadLimits()).toMatchObject({activeAgents:limit==='activeAgents'?2:64,childrenPerRun:4});
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'나눠서 해줘',idempotencyKey:'q1'});
  const children=async()=>(await service.detail(session.id)).runs.filter(run=>run.parentRunId===accepted.runId);
  // Two run, two wait as queued (not refused); the fifth is past childrenPerRun.
  await waitFor(async()=>{const runs=await children();return runs.length===4&&runs.filter(run=>run.state==='queued').length===2;});
  expect((await children()).filter(run=>run.state==='running')).toHaveLength(2);
  const waiting=(await service.detail(session.id,true)).runs.filter(run=>run.state==='queued');expect(waiting).toHaveLength(2);
  for(const run of waiting){expect(run.waitReason).toContain('agent.limits.'+limit);expect(run.waitReason).toContain('하위 에이전트 2/2');}
  expect((await children()).every(run=>run.waitReason===undefined)).toBe(true); // old strict clients
  release();
  const result=await service.completion(accepted.runId,AbortSignal.timeout(30_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'all collected'});
  const runs=await children();
  expect(runs).toHaveLength(4);
  expect(runs.every(run=>run.state==='succeeded')).toBe(true);
  const detail=await service.detail(session.id);
  const spawned=detail.events.filter(event=>event.runId===accepted.runId&&event.type==='tool.result'&&event.payload.name==='spawn_agent');
  expect(spawned.filter(event=>event.payload.isError)).toHaveLength(1);
  expect(JSON.stringify(spawned.find(event=>event.payload.isError)?.payload)).toContain('최대 4개');
  // The real limit is named, not always activeAgents (0.1.52 said "64 sub-agents already run" for the account limit).
  expect(JSON.stringify(spawned)).toContain('It is queued: agent.limits.'+limit);expect(JSON.stringify(spawned)).toContain('do this work yourself');
 },60000);

 it('tells the parent once to do the work itself when a child still waits for a slot',async()=>{
  await f.store.set(agentLimitsFile,JSON.stringify({activeAgents:2}));
  const hold=new Promise<void>(()=>undefined),note='아직 시작하지 못했습니다';
  const {service,model}=await make((request):Turn=>{
   if(isChild(request))return {hold,text:'never'};
   const results=toolResults(request),ids=results.filter(item=>item.name==='spawn_agent').flatMap(item=>/agent ([0-9a-f-]{36})/.exec(item.text)?.[1]??[]);
   if(!results.length)return {tools:Array.from({length:3},(_,index)=>({name:'spawn_agent',args:{role:'task',task:'part '+index}}))};
   if(results.some(item=>item.name==='cancel_agent'))return {text:'done myself'};
   if(userTexts(request).some(text=>text.includes(note)))return {tools:ids.map(runId=>({name:'cancel_agent',args:{runId}}))};
   return {tools:[{name:'wait_agent',args:{runIds:ids,timeoutMs:1000}}]};
  },{childWaitNoticeMs:200});
  await service.reloadLimits();
  const session=await service.createSession({}),accepted=await service.submit(session.id,{message:'나눠서 해줘',idempotencyKey:'late'});
  expect(await service.completion(accepted.runId,AbortSignal.timeout(30_000))).toMatchObject({state:'succeeded',finalText:'done myself'});
  const told=userTexts(model.requests.filter(request=>!isChild(request)).at(-1)!).filter(text=>text.includes(note));
  expect(told).toHaveLength(1);expect(told[0]).toContain('agent.limits.activeAgents');expect(told[0]).toContain('직접 하세요');
 },60000);

 it('does not count a resumed child as a new one',async()=>{
  await f.store.set(agentLimitsFile,JSON.stringify({childrenPerRun:2}));
  const hold=new Promise<void>(()=>undefined);
  let first='';
  const {service}=await make((request):Turn=>{
   if(isChild(request))return {hold,text:'never'};
   const results=toolResults(request);
   if(results.length===1)first=/agent ([0-9a-f-]{36})/.exec(results[0]!.text)?.[1]??'';
   switch(results.length){
    case 0:return {tools:[{name:'spawn_agent',args:{role:'task',task:'first part'}}]};
    case 1:return {tools:[{name:'cancel_agent',args:{runId:first}}]};
    case 2:return {tools:[{name:'resume_agent',args:{runId:first}}]};
    case 3:return {tools:[{name:'spawn_agent',args:{role:'task',task:'second part'}}]};
    case 4:return {tools:[{name:'spawn_agent',args:{role:'task',task:'third part'}}]};
    default:return {text:'done'};
   }
  });
  await service.reloadLimits();
  const session=await service.createSession({});
  const accepted=await service.submit(session.id,{message:'resume_agent 테스트',idempotencyKey:'r1'});
  expect(await service.completion(accepted.runId,AbortSignal.timeout(30_000))).toMatchObject({state:'succeeded'});
  const results=(await service.detail(session.id)).events.filter(event=>event.runId===accepted.runId&&event.type==='tool.result');
  const byName=(name:string)=>results.filter(event=>event.payload.name===name);
  expect(byName('resume_agent').map(event=>event.payload.isError)).toEqual([false]);
  // first + second fit in childrenPerRun 2 although the resumed run came between them; the third does not.
  expect(byName('spawn_agent').map(event=>event.payload.isError)).toEqual([false,false,true]);
 },60000);

 it('lets an agent list, read, steer, wait for and cancel other conversations as panes',async()=>{
  await f.store.set(paneSettingsFile,JSON.stringify({confirmOther:false}));
  let releaseB!:()=>void;const gateB=new Promise<void>(resolve=>{releaseB=resolve;});
  const never=new Promise<void>(()=>undefined);
  let finishedB!:()=>void;const doneB=new Promise<void>(resolve=>{finishedB=resolve;});
  let paneB='',paneC='',seenA:string[]=[],seenSearch:string[]=[];
  const {service}=await make((request):Turn=>{
   const user=firstUser(request);
   if(user.includes('B-task'))return userTexts(request).some(text=>text.includes('please finish'))?{text:'B finished work'}:{hold:gateB,text:'B first part'};
   if(user.includes('C-task'))return {hold:never,text:'C'};
   if(user.includes('SEARCH')){seenSearch=toolResults(request).map(item=>item.text);}
   if(user.includes('SEARCH'))return toolResults(request).length?{text:'found'}:{tools:[{name:'tool_search',args:{query:'herdr-style agent panes'}}]};
   const results=toolResults(request);
   seenA=results.map(item=>item.text);
   switch(results.length){
    case 0:return {tools:[{name:'pane',args:{action:'list'}}]};
    case 1:return {tools:[{name:'pane',args:{action:'read',pane:paneB}}]};
    case 2:return {tools:[{name:'pane',args:{action:'send',pane:paneB,text:'please finish',mode:'steer'}}]};
    // B is already finished when A starts to wait: its output since A's instruction still counts, the instruction itself does not.
    case 3:return {hold:doneB,tools:[{name:'pane',args:{action:'wait',pane:paneB,until:'output:finish',timeoutMs:5000}}]};
    case 4:return {tools:[{name:'pane',args:{action:'wait',pane:paneB,until:'idle',timeoutMs:30000}}]};
    case 5:return {tools:[{name:'pane',args:{action:'cancel',pane:paneC}}]};
    default:return {text:'A done'};
   }
  });
  const b=await service.createSession({}),c=await service.createSession({}),a=await service.createSession({});
  paneB=paneIdOf(b.id);paneC=paneIdOf(c.id);
  const runB=await service.submit(b.id,{message:'B-task',idempotencyKey:'b'});
  const runC=await service.submit(c.id,{message:'C-task',idempotencyKey:'c'});
  await waitFor(async()=>(await service.detail(b.id)).events.some(event=>event.type==='run.started')&&(await service.detail(c.id)).events.some(event=>event.type==='run.started'));
  // B is let go once the instruction reached it.
  void waitFor(async()=>(await service.detail(b.id)).events.some(event=>event.type==='run.steered'),30_000).then(releaseB,releaseB);
  void waitFor(async()=>(await service.detail(b.id)).events.some(event=>event.type==='run.finished'),30_000).then(finishedB,finishedB);
  const runA=await service.submit(a.id,{message:'A-task: use the pane tool',idempotencyKey:'a'});
  expect(await service.completion(runA.runId,AbortSignal.timeout(40_000))).toMatchObject({state:'succeeded',finalText:'A done'});
  const out=(await service.detail(a.id)).events.filter(event=>event.runId===runA.runId&&event.type==='tool.result').map(event=>JSON.stringify(event.payload));
  expect(out).toHaveLength(6);
  expect(out.every(text=>!text.includes('"isError":true'))).toBe(true);
  const texts=seenA;
  expect(texts[0]).toMatch(new RegExp(paneB+'\\s+working'));
  expect(texts[0]).toContain(paneIdOf(a.id));
  expect(texts[0]).toMatch(/작업 중 \d+/);
  expect(texts[1]).toContain('▶ started');
  expect(texts[2]).toContain('진행 중인 실행에 넣었습니다');
  expect(texts[3]).toContain('matched: ');
  expect(texts[3]).toContain('B finished work');
  expect(texts[4]).toMatch(new RegExp('\\['+paneB+' idle'));
  expect(texts[5]).toMatch(/실행 [0-9a-f]{8} cancelled/);
  // The instruction shows who put it in.
  const steered=(await service.detail(b.id)).events.find(event=>event.type==='run.steered')!;
  expect(steered.payload).toMatchObject({sender:'🤖 메인 에이전트 '+paneIdOf(a.id)});
  expect(String(steered.payload.text)).toBe('🤖 메인 에이전트 '+paneIdOf(a.id)+' → please finish');
  expect((await service.completion(runC.runId,AbortSignal.timeout(10_000))).state).toBe('cancelled');
  expect((await service.completion(runB.runId,AbortSignal.timeout(10_000))).state).toBe('succeeded');
  // The web view lists every pane with its state counts.
  const panes=await service.panes();
  expect(panes.items.map(item=>item.pane)).toEqual(expect.arrayContaining([paneIdOf(a.id),paneB,paneC]));
  // tool_search finds the pane tool and the agentos-panes skill.
  const s=await service.createSession({});
  const search=await service.submit(s.id,{message:'SEARCH',idempotencyKey:'s'});
  await service.completion(search.runId,AbortSignal.timeout(20_000));
  const found=seenSearch[0]!;
  expect(found).toMatch(/- pane\b/);
  expect(found).toMatch(/- agentos-panes \[skill\]/);
 },90000);
});

describe('pane tool rules (native-panes.ts)',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60000);
 afterEach(async()=>{await f?.close();},60000);
 async function session(title:string,parent:string|null=null,run?:string){
  const id=randomUUID();
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,parent_session_id) VALUES(${id},${title},'console',${parent})`;
  if(run)await f.db.sql`INSERT INTO native_runs(id,session_id,role,prompt,prompt_hash,state,parent_run_id) VALUES(${randomUUID()},${id},${parent?'task':'main'},'p',${'0'.repeat(64)},${run},${null})`.catch(()=>undefined);
  return id;
 }
 function host(caller:Partial<PaneCaller>&{sessionId:string},extra:Partial<PaneHost>&{roles?:Record<string,'owner'|'guest'|'member'>}={}){
  const calls:{inject:unknown[];confirm:string[]}={inject:[],confirm:[]};
  const full:PaneHost={db:f.db,active:()=>[],openQuestions:()=>0,sessionRole:async id=>extra.roles?.[id]??'owner',
   caller:{runId:randomUUID(),role:'main',runRole:'owner',mainSessionId:caller.sessionId,label:'메인 에이전트 '+paneIdOf(caller.sessionId),...caller},
   inject:async(sessionId,text,options)=>{calls.inject.push({sessionId,text,...options});return {runId:randomUUID(),how:'queued',state:'queued'};},
   cancelRun:async()=>'cancelled',clearQueue:async()=>0,
   confirm:async text=>{calls.confirm.push(text);return {ok:false,reason:'아니요'};},
   confirmOther:async()=>true,attention:()=>({arrived:new Promise<void>(()=>undefined),off:()=>undefined}),...extra};
  return {tool:paneTool(full),calls,host:full};
 }
 const text=(result:{content:{type:string;text?:string}[]})=>result.content.map(part=>part.text??'').join('');

 it('maps run states to pane states',()=>{
  expect(paneState({state:'running'},{child:true,questions:0})).toBe('working');
  expect(paneState({state:'running'},{child:false,questions:1})).toBe('blocked');
  expect(paneState({state:'queued'},{child:true,questions:0})).toBe('queued');
  expect(paneState({state:'succeeded'},{child:true,questions:0})).toBe('done');
  expect(paneState({state:'succeeded'},{child:false,questions:0})).toBe('idle');
  expect(paneState({state:'failed'},{child:true,questions:0})).toBe('failed');
 });

 it('keeps other conversations to owner and manager runs, closes guests\' and members\', and asks before writing there',async()=>{
  const mine=await session('mine',null,'running'),child=await session('helper',mine,'running'),other=await session('other',null,'running'),guest=await session('guest talk',null,'running');
  // A member's run reaches only its own conversation.
  const member=host({sessionId:mine,runRole:'member'});
  await expect(member.tool.execute('m1',{action:'read',pane:paneIdOf(other)})).rejects.toMatchObject({code:'forbidden'});
  expect(text(await member.tool.execute('m2',{action:'read',pane:paneIdOf(child)}))).toContain(paneIdOf(child));
  const listed=text(await member.tool.execute('m3',{action:'list'}));
  expect(listed).toContain(paneIdOf(child));
  expect(listed).not.toContain(paneIdOf(other));
  // An owner's run: a guest's conversation stays closed and is left out of the list.
  const owner=host({sessionId:mine},{roles:{[guest]:'guest'}});
  await expect(owner.tool.execute('o1',{action:'read',pane:paneIdOf(guest)})).rejects.toMatchObject({code:'forbidden'});
  const all=await listPanes(owner.host,{caller:owner.host.caller});
  expect(all.items.map(item=>item.pane)).toEqual(expect.arrayContaining([paneIdOf(mine),paneIdOf(child),paneIdOf(other)]));
  expect(all.items.map(item=>item.pane)).not.toContain(paneIdOf(guest));
  expect(all.hidden).toBe(1);
  // The owner's own view lists it, marked.
  expect((await listPanes(owner.host,{caller:null})).items.find(item=>item.pane===paneIdOf(guest))).toMatchObject({restricted:true});
  // Writing into another conversation asks first; refused, nothing goes in.
  await expect(owner.tool.execute('o2',{action:'send',pane:paneIdOf(other),text:'hi'})).rejects.toMatchObject({code:'forbidden'});
  expect(owner.calls.confirm).toHaveLength(1);
  expect(owner.calls.confirm[0]).toContain('다른 대화 "other"');
  expect(owner.calls.inject).toHaveLength(0);
  // Own sub-agent: no card, the words carry the sender.
  await owner.tool.execute('o3',{action:'send',pane:paneIdOf(child),text:'go on',mode:'followUp'});
  expect(owner.calls.confirm).toHaveLength(1);
  expect(owner.calls.inject).toEqual([expect.objectContaining({sessionId:child,text:'🤖 메인 에이전트 '+paneIdOf(mine)+' → go on',sender:'🤖 메인 에이전트 '+paneIdOf(mine),mode:'followUp',child:true})]);
  // agent.paneConfirm off: no card for the owner's other conversations; approved cards let it through as well.
  const free=host({sessionId:mine},{confirmOther:async()=>false});
  await free.tool.execute('f1',{action:'send',pane:paneIdOf(other),text:'hello'});
  expect(free.calls.confirm).toHaveLength(0);
  expect(free.calls.inject).toHaveLength(1);
  // Answers to questions and cards are the requester's.
  await expect(free.tool.execute('f2',{action:'send',pane:paneIdOf(other),text:'질문: 계속할까요?\n허용'})).rejects.toMatchObject({code:'forbidden'});
  await expect(free.tool.execute('f3',{action:'interrupt',pane:paneIdOf(mine)})).rejects.toMatchObject({code:'invalid_input'});
 });

 it('shows terminals as panes and drives them with the terminal runtime',async()=>{
  const mine=await session('mine',null,'running');
  const sent:unknown[]=[];
  const terminal:PaneTerminal={address:'t1',name:'build',program:'zsh',state:'idle',createdBy:mine,statusAt:new Date().toISOString(),title:'make'};
  const terminals={list:async()=>({available:true,terminals:[terminal]}),get:async()=>terminal,screen:async()=>({text:'$ make\nok'}),input:async(_address:string,body:unknown)=>{sent.push(body);return {ok:true};},interrupt:async()=>({ok:true}),wait:async()=>terminal,kill:async()=>({ok:true})};
  const {tool}=host({sessionId:mine},{terminals:{terminals,policy:()=>'main'}});
  const listed=text(await tool.execute('t1',{action:'list'}));
  expect(listed).toMatch(/t:t1\s+idle\s+terminal/);
  expect(listed).toContain('터미널 1개 포함');
  expect(text(await tool.execute('t2',{action:'read',pane:'t:t1'}))).toContain('$ make');
  await tool.execute('t3',{action:'send',pane:'t:t1',text:'ls'});
  expect(sent).toEqual([{text:'ls'}]);
  expect(text(await tool.execute('t4',{action:'wait',pane:'t:t1',until:'output:^ok$',timeoutMs:2000}))).toContain('matched');
  // Off: terminals are not panes.
  const off=host({sessionId:mine},{terminals:{terminals,policy:()=>'off'}});
  expect(text(await off.tool.execute('t5',{action:'list'}))).not.toContain('t:t1');
 });

 it('ships the agentos-panes skill to every role',()=>{
  for(const role of ['main','coding','task'] as const)expect(builtinSkills(role).map(skill=>skill.name)).toContain('agentos-panes');
  const skill=builtinSkills('task').find(item=>item.name==='agentos-panes')!;
  expect(skill.content).toMatch(/pane \{action:"wait"/);
  expect(skill.content).toContain('herdr');
 });
});
