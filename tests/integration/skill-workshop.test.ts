import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import type {Principal} from '@agent-os/contracts';
import type {ModelStreamRequest} from '@agent-os/contracts';
import {SkillWorkshopView} from '@agent-os/contracts/skill-workshop';
import {LibraryService} from '../../apps/control/src/library.ts';
import {redactSecrets} from '../../apps/control/src/light-model.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import type {NativeRunContext} from '../../apps/control/src/native-requester.ts';
import {SkillWorkshop,installSkillWorkshop,parseSkillDraft,registerSkillWorkshopRoutes,runSummary,workshopSettingRows} from '../../apps/control/src/skill-workshop.ts';
import type {AuthService} from '../../apps/control/src/auth.ts';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,systemPromptOf,toolResults,type Turn} from './native-model.ts';

// Assembled at run time so no key-shaped literal sits in the source.
const fakeKey=['sk','ant','api03','Qw'.repeat(24)].join('-');
const fakeGithub=['ghp',('Ab1'.repeat(14))].join('_');
const skill=(name:string,steps:string)=>'---\nname: '+name+'\ndescription: 릴리스 전에 저장소 상태와 테스트를 점검하는 절차\n---\n# 릴리스 점검\n\n## 언제 쓰나\n릴리스 직전에.\n\n## 단계\n'+steps;
const releaseSteps='1. `git status`로 작업 트리가 깨끗한지 확인한다.\n2. /Users/owner/code/app 에서 `pnpm test`를 실행한다. 키 '+fakeKey+' 는 쓰지 않는다.\n3. 실패가 있으면 원인을 적고, 없으면 태그를 만든다.\n';
const otherSteps='1. `docker ps`로 컨테이너 상태를 본다.\n2. 멈춘 컨테이너의 로그를 `docker logs <name>`으로 읽는다.\n3. 원인을 정리해 재시작 여부를 보고한다.\n';
const run=(runId='r1',sessionId='s1'):NativeRunContext=>({runId,sessionId,role:'main',authority:()=>({requester:{kind:'owner'},taintedBy:undefined}),afterRun:()=>{}});

describe('skill workshop: drafts made safe',()=>{
 it('reads a SKILL.md reply, normalises the name and removes secrets and personal paths',()=>{
  const parsed=parseSkillDraft('```markdown\n'+skill('Release Check!',releaseSteps)+'```','/Users/owner')!;
  expect(parsed.name).toBe('release-check');
  expect(parsed.content).toMatch(/^---\nname: release-check\ndescription: "릴리스 전에/);
  expect(parsed.content).not.toContain(fakeKey);
  expect(parsed.content).toContain('[redacted: api key]');
  expect(parsed.content).not.toContain('/Users/owner');
  expect(parsed.content).toContain('~/code/app');
  expect(parseSkillDraft('NONE')).toBeNull();
  expect(parseSkillDraft('그냥 설명입니다')).toBeNull();
  expect(parseSkillDraft('---\nname: x\ndescription: d\n---\n단계 없이 길게 쓴 본문입니다. 번호가 매겨진 단계가 하나도 없습니다.')).toBeNull();
 });
 it('redacts the usual token shapes, tokens in URLs and token-looking path segments',()=>{
  const text=redactSecrets('Authorization: Bearer abcdefghijklmnop1234 '+fakeGithub+' https://user:pw@example.com/x?token=abc123&q=1 /api/files/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8/raw password=hunter22');
  expect(text).not.toContain('abcdefghijklmnop1234');
  expect(text).not.toContain(fakeGithub);
  expect(text).not.toContain('user:pw');
  expect(text).not.toContain('abc123');
  expect(text).not.toContain('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8');
  expect(text).not.toContain('hunter22');
  expect(text).toContain('q=1');
 });
 it('summarises a run as the request, one line per tool call (failures marked) and the answer',()=>{
  const summary=runSummary('배포해줘','배포했습니다',[{type:'tool.start',payload:{toolCallId:'a',name:'exec',input:{command:'pnpm build'}}},{type:'tool.result',payload:{toolCallId:'a',isError:true}},{type:'tool.start',payload:{toolCallId:'b',name:'read_file',input:{path:'README.md'}}}]);
  expect(summary).toContain('1. exec command=pnpm build (실패)');
  expect(summary).toContain('2. read_file path=README.md');
  expect(summary).toContain('최종 답변:\n배포했습니다');
 });
});

describe('skill workshop over real runs of the native agent',()=>{
 let f:IntegrationFixture,agent:NativeAgentService|undefined,workshop:SkillWorkshop|undefined;
 beforeEach(async()=>{f=await integrationFixture();await mkdir(join(f.config.home,'native-workspace'),{recursive:true});},60000);
 afterEach(async()=>{await workshop?.close();workshop=undefined;await agent?.close();agent=undefined;await f.close();},60000);
 const delegated=():Principal=>({...f.owner,delegated:true});
 const until=async(check:()=>Promise<boolean>|boolean,what:string)=>{for(let attempt=0;attempt<500;attempt++){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw new Error('timed out waiting for '+what);};
 /** The main agent lists its workspace `calls` times in one response, then answers; the workshop's request gets `draft`. */
 const make=async(draft:()=>string,calls=8)=>{
  const workshopRequests:ModelStreamRequest[]=[];
  const model=scriptedModel((request):Turn=>{
   if(systemPromptOf(request).startsWith('You review a finished run of AgentOS Agent')){workshopRequests.push(request);return {text:draft()};}
   if(!toolResults(request).length)return {tools:Array.from({length:calls},()=>({name:'list_dir',args:{path:'.'}}))};
   return {text:'점검을 마쳤습니다.'};
  });
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:join(f.config.home,'native-workspace'),protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async()=>{}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  return {agent,workshopRequests};
 };
 const ask=async(service:NativeAgentService,message:string)=>{
  const session=await service.createSession({});
  const {runId}=await service.submit(session.id,{message,idempotencyKey:message});
  await service.completion(runId,AbortSignal.timeout(20_000));
  return runId;
 };

 it('drafts a pending skill after a long successful run, hides it until approved, publishes it to the Library and undoes it',async()=>{
  let reply=skill('release-check',releaseSteps);
  const {agent:service,workshopRequests}=await make(()=>reply);
  const library=new LibraryService(f.db,f.config,{ensure:async()=>{},appendSnapshot:async()=>''} as never);
  let clock=new Date();
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:service,library,home:'/Users/owner',now:()=>clock});
  await workshop.start();
  installSkillWorkshop(service,workshop);

  // Off by default: a finished run is not even looked at.
  await ask(service,'릴리스 점검해줘 1');
  await workshop.idle();
  expect(workshopRequests).toHaveLength(0);
  expect((await workshop.view(f.owner)).items).toEqual([]);

  await workshop.updateSettings({enabled:true});
  const first=await ask(service,'릴리스 점검해줘 2');
  await until(async()=>(await workshop!.view(f.owner)).items.length===1,'a draft');
  const view=SkillWorkshopView.parse(await workshop.view(f.owner));
  const draft=view.items[0]!;
  expect(draft).toMatchObject({name:'release-check',state:'pending',sourceRunId:first,toolCalls:8,stale:false,library:null});
  expect(draft.content).not.toContain(fakeKey);
  expect(draft.content).not.toContain('/Users/owner');
  // What the small model read was redacted too, and listed the tool calls.
  const sent=JSON.stringify(workshopRequests[0]!.context);
  expect(sent).toContain('list_dir');expect(sent).toContain('릴리스 점검해줘 2');
  // Pending: the agent sees nothing of it. A task run sees no skills at all; a main run sees only the built-in AgentOS skills.
  const taskRun=():NativeRunContext=>({...run(),role:'task'});
  expect(workshop.tools(taskRun()).map(tool=>tool.name)).toEqual(['skill_read']); // only the shipped agentos-panes skill: every role reads it
  expect(workshop.skills('task').map(item=>item.name)).toEqual(['security-review','agentos-panes']); // shipped for every role; no approved or pending skill
  expect(service.runTools(taskRun()).map(tool=>tool.name)).toContain('skill_read'); // the shipped agentos-panes skill
  // No list in the prompt any more (tool_search finds them): the guide line is empty, the index has the built-in skills.
  expect(workshop.guide('main')).toBe('');
  expect(workshop.skills('main').map(item=>item.name)).toContain('adversarial-review');
  expect(JSON.stringify(workshop.skills('main'))).not.toContain('Owner-approved');

  // Only the owner decides; a delegated agent credential is refused.
  await expect(workshop.approve(delegated(),draft.id)).rejects.toMatchObject({status:403});
  const approved=await workshop.approve(f.owner,draft.id);
  expect(approved).toMatchObject({state:'approved',previousState:'pending',library:{name:'release-check',version:1}});
  const published=await library.get(f.owner,approved.library!.id);
  expect(published.resource).toMatchObject({kind:'skill',name:'release-check'});
  expect(published.versions[0]!.content).toBe(draft.content);
  // Approved: the agent gets skill_read and finds the skill with tool_search (not in the prompt); reading counts as use.
  expect(service.extraGuide('main')).not.toContain('release-check');
  expect(service.skillIndex('main')).toContainEqual(expect.objectContaining({name:'release-check',description:expect.stringContaining('릴리스 전에')}));
  const tool=service.runTools(run()).find(item=>item.name==='skill_read')!;
  expect(tool).toBeDefined();
  const listed=await tool.execute('1',{} as never);
  expect((listed.content[0] as {text:string}).text).toContain('release-check');
  const read=await tool.execute('2',{name:'release-check'} as never);
  expect((read.content[0] as {text:string}).text).toContain('## 단계');
  expect((await workshop.view(f.owner)).items[0]).toMatchObject({uses:1,lastUsedAt:clock.toISOString()});

  // Not read for 60 days: a clean-up candidate (deletion stays with the owner).
  clock=new Date(clock.getTime()+61*86_400_000);
  expect((await workshop.view(f.owner)).items[0]!.stale).toBe(true);
  clock=new Date();

  // The same procedure again is not drafted twice.
  await ask(service,'릴리스 점검해줘 3');
  await until(async()=>(await workshop!.view(f.owner)).recent.length===2,'the second run considered');
  expect((await workshop.view(f.owner)).recent[0]).toMatchObject({outcome:'duplicate'});
  expect((await workshop.view(f.owner)).items).toHaveLength(1);

  // Revert: pending again, hidden again (the Library version stays, immutable).
  expect(await workshop.revert(f.owner,draft.id)).toMatchObject({state:'pending',previousState:'approved'});
  expect(workshop.tools({...run(),role:'task'}).map(tool=>tool.name)).toEqual(['skill_read']); // only the shipped agentos-panes skill: every role reads it
  expect(JSON.stringify(workshop.skills('main'))).not.toContain('Owner-approved');
  expect(await workshop.reject(f.owner,draft.id)).toMatchObject({state:'rejected'});
  await expect(workshop.reject(f.owner,draft.id)).rejects.toMatchObject({status:409});

  // A different procedure, then the daily limit.
  reply=skill('container-check',otherSteps);
  await workshop.updateSettings({dailyLimit:2});
  await ask(service,'컨테이너 점검해줘');
  await until(async()=>(await workshop!.view(f.owner)).items.length===2,'a second draft');
  reply=skill('third-thing','1. 세 번째 절차의 첫 단계를 수행한다.\n2. 두 번째 단계에서 결과를 확인한다.\n3. 마지막으로 보고서를 작성한다.\n');
  await ask(service,'세 번째 일');
  await until(async()=>(await workshop!.view(f.owner)).recent[0]?.outcome==='limit','the daily limit');
  expect((await workshop.view(f.owner)).today).toEqual({created:2,limit:2});

  // Deleted drafts are gone for good and their procedure is not drafted again.
  const second=(await workshop.view(f.owner)).items.find(item=>item.name==='container-check')!;
  await expect(workshop.remove(delegated(),second.id)).rejects.toMatchObject({status:403});
  await workshop.remove(f.owner,second.id);
  expect((await workshop.view(f.owner)).items.map(item=>item.name)).toEqual(['release-check']);

  // Stored and loaded again by a new instance.
  const again=new SkillWorkshop({db:f.db,store:f.store,agent:service});
  expect((await again.view(f.owner)).items.map(item=>item.state)).toEqual(['rejected']);
 },60_000);

 it('leaves short runs, a model that says NONE and runs below the threshold alone',async()=>{
  const {agent:service,workshopRequests}=await make(()=>'NONE',3);
  workshop=new SkillWorkshop({db:f.db,store:f.store,agent:service});
  await workshop.start();
  await workshop.updateSettings({enabled:true});
  await ask(service,'짧은 일');
  await workshop.idle();
  expect(workshopRequests).toHaveLength(0);
  await workshop.updateSettings({minToolCalls:3});
  await ask(service,'짧은 일 2');
  await until(async()=>(await workshop!.view(f.owner)).recent.length===1,'the run considered');
  expect((await workshop.view(f.owner)).recent[0]).toMatchObject({outcome:'not_reusable',toolCalls:3});
  expect((await workshop.view(f.owner)).items).toEqual([]);
 },60_000);

 it('keeps its settings in the agentos_settings rows and serves owner-only routes',async()=>{
  const rows=workshopSettingRows(f.store);
  expect(rows.map(row=>row.key)).toEqual(['workshop.enabled','workshop.minToolCalls','workshop.dailyLimit','workshop.staleDays']);
  expect(await rows[0]!.read()).toBe(false);
  await rows[0]!.write(rows[0]!.parse('켜기'));
  await rows[1]!.write(rows[1]!.parse('12'));
  expect(()=>rows[2]!.parse(0)).toThrow();
  const service=new SkillWorkshop({db:f.db,store:f.store,agent:{} as never});
  expect(await service.settings()).toMatchObject({enabled:true,minToolCalls:12,dailyLimit:5,staleDays:60});

  const app=Fastify();
  const auth={ownerPrincipal:async(headers:Headers)=>headers.get('x-test-agent')?delegated():f.owner,requireOwnerMutation:async(headers:Headers)=>headers.get('x-test-agent')?delegated():f.owner} as unknown as AuthService;
  registerSkillWorkshopRoutes(app,{workshop:service,auth});
  const got=await app.inject({method:'GET',url:'/api/skill-workshop'});
  expect(got.statusCode).toBe(200);
  expect(SkillWorkshopView.parse(got.json())).toMatchObject({items:[],library:false});
  expect((await app.inject({method:'GET',url:'/api/skill-workshop',headers:{'x-test-agent':'1'}})).statusCode).toBe(403);
  expect((await app.inject({method:'PUT',url:'/api/skill-workshop/settings',payload:{dailyLimit:3}})).json()).toMatchObject({dailyLimit:3});
  expect((await app.inject({method:'POST',url:'/api/skill-workshop/00000000-0000-4000-8000-000000000000/approve'})).statusCode).toBe(404);
  await app.close();
 });
});
