import {randomUUID} from 'node:crypto';
import {chmod,mkdir,readFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import Fastify,{type FastifyInstance} from 'fastify';
import {ZodError} from 'zod';
import {afterEach,beforeEach,describe,expect,it} from 'vitest';
import {AppError} from '@agent-os/contracts';
import {ChatRecommendations,cliConfirmCode,cliHarnessModels,cliHarnessNote,cliHarnessProblem,recommendationLimits} from '@agent-os/contracts/chat-start';
import {cliAgentDefinitions} from '@agent-os/contracts/cli-agents';
import type {NativeQuestionQueue,NativeRequester} from '@agent-os/contracts/native-agent';
import {appendEvent} from '@agent-os/db';
import {agentRoutePolicy} from '../../apps/control/src/agent-route-policy.ts';
import {collectRecommendations,safeLine} from '../../apps/control/src/chat-recommendations.ts';
import {ChatStartService,registerChatStartRoutes} from '../../apps/control/src/chat-start.ts';
import {CliAgentService} from '../../apps/control/src/cli-agents.ts';
import {NativeAgentService} from '../../apps/control/src/native-agent.ts';
import {withRecommendation} from '../../apps/web/src/agent-chat-start.tsx';
import {integrationFixture,type IntegrationFixture} from './fixtures.ts';
import {connectionId,nativeSpec,scriptedModel,userTexts} from './native-model.ts';

const now=Date.now(),iso=(minutes:number)=>new Date(now-minutes*60_000).toISOString();
const noQuestions=async():Promise<NativeQuestionQueue>=>({scope:'all',questions:[]});

describe('recommendations: rules',()=>{
 let f:IntegrationFixture;
 beforeEach(async()=>{f=await integrationFixture();},60_000);
 afterEach(async()=>{await f?.close();},60_000);
 /** A conversation with one run; `todos` is its last todo list. */
 async function conversation(input:{title:string;state:string;minutes:number;todos?:[string,string][];requester?:NativeRequester|null;error?:string;prompt?:string;key?:string;archived?:boolean;channel?:string}){
  const id=randomUUID(),run=randomUUID(),at=iso(input.minutes);
  await f.db.sql`INSERT INTO native_sessions(id,title,channel,external_ref,created_at,updated_at,archived_at) VALUES(${id},${input.title},${input.channel??'console'},${input.channel?'ref-'+id:null},${at},${at},${input.archived?at:null})`;
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,error_message,created_at,finished_at) VALUES(${run},${id},'main',${input.key??'k-'+run},${input.prompt??'해 줘'},${'0'.repeat(64)},${input.state},${input.error??null},${at},${['queued','running'].includes(input.state)?null:at})`;
  const event=(type:string,payload:unknown)=>f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${id},${run},${type},${JSON.stringify(payload)})`;
  await event('run.queued',{position:0,...input.requester===null?{}:{requester:input.requester??{kind:'owner'}}});
  if(input.todos)await event('tool.start',{toolCallId:'t',name:'todo_write',input:{todos:input.todos.map(([content,status])=>({content,status}))}});
  return {id,run};
 }
 const collect=(change:Partial<Parameters<typeof collectRecommendations>[0]>={})=>collectRecommendations({db:f.db,questions:noQuestions,knownSecrets:()=>[],now,dismissed:new Set(),...change});
 const ask=(sessionId:string,question:string)=>({askId:randomUUID(),sessionId,sessionTitle:'x',subAgent:null,runId:'12345678',kind:'question',askedAt:iso(5),question:{question,options:[]},batchable:true});

 it('takes each source, best first, one per conversation, and says why',async()=>{
  const failed=await conversation({title:'배포 스크립트',state:'failed',minutes:50,error:'timeout',todos:[['a','completed'],['b','pending']]});
  const cut=await conversation({title:'문서 정리',state:'interrupted',minutes:20});
  const cancelled=await conversation({title:'로고 시안',state:'cancelled',minutes:3});
  const todo=await conversation({title:'테스트 보강',state:'succeeded',minutes:40,todos:[['끝난 일','completed'],['브라우저 테스트','pending']]});
  const waiting=await conversation({title:'결제 설계',state:'failed',minutes:10});
  await conversation({title:'다 끝난 대화',state:'succeeded',minutes:2,todos:[['끝','completed']]});
  await conversation({title:'일하는 중',state:'running',minutes:1,todos:[['하는 일','in_progress']]});
  const items=await collect({questions:async()=>({scope:'all',questions:[ask(waiting.id,'어느 쪽으로 할까요?')]}) as unknown as NativeQuestionQueue});
  expect(items.map(item=>[item.source,item.title])).toEqual([['question','결제 설계'],['run','문서 정리'],['run','배포 스크립트'],['todo','테스트 보강'],['run','로고 시안']]);
  expect(items[0]!.why).toBe('답을 기다립니다: 어느 쪽으로 할까요?');
  expect(items[2]!.why).toBe('작업이 실패했습니다 · 할 일 1/2 · timeout');
  expect(items[3]!.why).toBe('남은 할 일 1개: 브라우저 테스트');
  expect(items.map(item=>item.sessionId)).toEqual([waiting,cut,failed,todo,cancelled].map(item=>item.id));
  // A question is answered in its own conversation; the others offer a first message, which never starts with a task's words.
  expect(items.map(item=>item.draft)).toEqual([null,...['문서 정리','배포 스크립트'].map(title=>'지난 대화 "'+title+'"에서 끝내지 못한 일을 이어서 해 줘. 먼저 어디까지 됐는지 확인해 줘.'),
   '지난 대화 "테스트 보강"에서 남은 할 일 "브라우저 테스트" 항목을 이어서 해 줘.',expect.stringContaining('로고 시안')]);
  expect(Date.parse(items[2]!.at)).toBe(Date.parse(iso(50)));
  expect(ChatRecommendations.parse({items}).items).toHaveLength(5);
 });

 it('takes waiting and failed graphs: a waiting one goes on in its conversation, a failed one offers a first message',async()=>{
  const one=await conversation({title:'큰 작업',state:'succeeded',minutes:100}),two=await conversation({title:'다른 작업',state:'succeeded',minutes:90});
  const graph=async(main:{id:string;run:string},title:string,state:string,stuck:string|null)=>f.db.sql`INSERT INTO native_task_graphs(id,session_id,run_id,title,concurrency,state,requester,stuck_at,stuck_reason,updated_at) VALUES(${randomUUID()},${main.id},${main.run},${title},2,${state},'{"kind":"owner"}',${stuck?iso(15):null},${stuck},${iso(15)})`;
  await graph(one,'조사 그래프','running','확인 카드를 기다립니다');await graph(one,'움직이는 그래프','running',null);await graph(two,'실패한 그래프','failed',null);
  const items=await collect();
  expect(items.map(item=>[item.source,item.title,item.sessionId])).toEqual([['graph','조사 그래프',one.id],['graph','실패한 그래프',two.id]]);
  expect(items[0]).toMatchObject({why:'작업 그래프가 기다립니다: 확인 카드를 기다립니다',draft:null});
  expect(items[1]!.draft).toBe('지난 대화 "다른 작업"에서 실패한 작업 그래프 "실패한 그래프"의 원인을 확인하고 이어서 해 줘.');
 });

 it('shows at most six, three of one source; a dismissed one stays away until its state changes',async()=>{
  for(let index=0;index<5;index++)await conversation({title:'실패 '+index,state:'failed',minutes:10+index});
  for(let index=0;index<5;index++)await conversation({title:'남음 '+index,state:'succeeded',minutes:30+index,todos:[['일','pending']]});
  const first=await collect();
  expect(first).toHaveLength(recommendationLimits.shown);
  expect(first.map(item=>item.title)).toEqual(['실패 0','실패 1','실패 2','남음 0','남음 1','남음 2']);
  const dismissed=new Set([first[0]!.id]);
  expect((await collect({dismissed})).map(item=>item.title).slice(0,3)).toEqual(['실패 1','실패 2','실패 3']);
  // Another failure of the same conversation is something new.
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,created_at,finished_at) VALUES(${randomUUID()},${first[0]!.sessionId},'main','again','다시',${'0'.repeat(64)},'failed',${iso(1)},${iso(1)})`;
  expect((await collect({dismissed}))[0]!.title).toBe('실패 0');
 });

 it('uses the owner\'s own web chats only: no channel, other person, automation, orchestrator, archived or old one, and looks past commands and notices',async()=>{
  const person=(manager:boolean)=>({kind:'discord',userId:'1',manager}) as unknown as NativeRequester;
  const guest=await conversation({title:'손님의 일',state:'failed',minutes:5,requester:person(false)});
  await conversation({title:'관리자의 일',state:'failed',minutes:6,requester:person(true)});
  await conversation({title:'내 디스코드 대화',state:'failed',minutes:6,channel:'discord'});
  await conversation({title:'자동화의 일',state:'failed',minutes:7,requester:{kind:'automation',id:'a'} as NativeRequester});
  await conversation({title:'보관함',state:'failed',minutes:8,archived:true});
  await conversation({title:'오래된 일',state:'failed',minutes:(recommendationLimits.recentDays+1)*1440});
  const lead=await conversation({title:'프로젝트 대화',state:'failed',minutes:4}),project=randomUUID();
  await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,state) VALUES(${project},${'p-'+project.slice(0,8)},'콘솔','/work/console','v',${lead.id},'active')`;
  await f.db.sql`UPDATE native_sessions SET project_id=${project} WHERE id=${lead.id}`;
  // One message of somebody else is enough to leave a conversation out.
  const mixed=await conversation({title:'섞인 대화',state:'failed',minutes:5}),other=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,created_at,finished_at) VALUES(${other},${mixed.id},'main','mcp','해 줘',${'0'.repeat(64)},'succeeded',${iso(20)},${iso(20)})`;
  await f.db.sql`INSERT INTO native_events(session_id,run_id,type,payload) VALUES(${mixed.id},${other},'run.queued',${JSON.stringify({position:0,requester:{kind:'automation',id:'b'}})})`;
  const noisy=await conversation({title:'명령만 나중에',state:'interrupted',minutes:9});
  for(const [key,prompt] of [['notice:x',''],['c-1','/usage']] as const)await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,created_at,finished_at) VALUES(${randomUUID()},${noisy.id},'main',${key},${prompt},${'0'.repeat(64)},'succeeded',${iso(1)},${iso(1)})`;
  await conversation({title:'요청자 기록이 없는 일',state:'failed',minutes:11,requester:null});
  const items=await collect({questions:async()=>({scope:'all',questions:[ask(guest.id,'손님 질문')]}) as unknown as NativeQuestionQueue});
  expect(items.map(item=>item.title)).toEqual(['명령만 나중에','요청자 기록이 없는 일']);
 });

 it('hides secrets, control and direction characters, clips, and quotes task text in a draft',async()=>{
  const token='gh'+'p_'+'A1b2C3d4'.repeat(5),known='correct-horse-battery';
  await conversation({title:'키 '+token+'\n다음 줄\u202e뒤집기',state:'failed',minutes:5,error:'암호 '+known});
  await conversation({title:'/mode full 하고 '+'가'.repeat(180),state:'succeeded',minutes:6,todos:[['/clear '+known,'pending']]});
  const items=await collect({knownSecrets:()=>[known]}),text=JSON.stringify(items);
  expect(text).not.toContain(token);expect(text).not.toContain(known);
  expect(items[0]!.title).not.toMatch(/[\n\u202e]/);expect(items[0]!.title).toContain('다음 줄 뒤집기');
  expect([...items[1]!.title].length).toBe(recommendationLimits.titleChars);
  expect(items[1]!.draft!.startsWith('지난 대화 "/mode full')).toBe(true);
  expect(safeLine('  a\t\u200bb  ',10)).toBe('a b');
 });

 it('answers with nothing when there is nothing',async()=>{expect(await collect()).toEqual([]);});
});

const fakeAgy=`#!/bin/sh
d="\${0%/*}"
case "$1" in
 --version) echo "agy 1.9.0-fake"; exit 0;;
 login) if [ -f "$d/logged-out" ]; then echo "Error: not signed in" >&2; exit 1; fi; echo 'Signed in'; exit 0;;
esac
pwd > "$d/cwd.txt"
printf '%s\\n' "$@" > "$d/args.txt"
[ -f "$d/slow" ] && /bin/sleep 20
printf '%s\\n' '{"event":"init","conversation_id":"c-1","init":{"cwd":"x"}}' \\
 '{"event":"step_update","step_update":{"conversation_id":"c-1","step_index":1,"state":"DONE","step_type":"tool","tool_name":"run_command","tool_info":{"name":"run_command","parameters":{"CommandLine":"ls"},"output":"a.txt"}}}' \\
 '{"event":"result","result":{"conversation_id":"c-1","status":"SUCCESS","response":"cli answer","usage":{"total_tokens":42}}}'
`;
describe('harness: a choice takes the existing path',()=>{
 let f:IntegrationFixture,workspace:string,bin:string,agent:NativeAgentService,model:ReturnType<typeof scriptedModel>,service:ChatStartService,app:FastifyInstance,suggestions=true;
 const auth={
  ownerPrincipal:async(headers:Headers)=>who(headers),requireOwnerMutation:async(headers:Headers)=>who(headers),
 } as unknown as Parameters<typeof registerChatStartRoutes>[1]['auth'];
 const who=(headers:Headers)=>{
  const value=headers.get('x-who');
  if(value==='owner')return f.owner;
  if(value==='delegated')return {...f.owner,delegated:true};
  if(value==='agent')return {id:'agent:1',kind:'agent',permissions:[],prefixes:[]};
  throw new AppError('unauthorized','로그인이 필요합니다.',401);
 };
 beforeEach(async()=>{
  f=await integrationFixture();workspace=join(f.config.home,'native-workspace');bin=join(f.root,'bin');
  await mkdir(workspace,{recursive:true});await mkdir(bin);await writeFile(join(bin,'agy'),fakeAgy);await chmod(join(bin,'agy'),0o755);
  model=scriptedModel(()=>({text:'own answer'}));
  agent=new NativeAgentService(f.db,{home:f.config.home,workspaceRoot:workspace,protectedRoots:[f.config.privateDir],environment:{kind:'bare_metal',evidence:['test']},models:model.api,store:f.store,audit:async(type,payload)=>{await appendEvent(f.db.sql,{type,payload});}});
  await agent.start();await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:false});
  // The vendors' own install folders are left out only by HOME: a real CLI of this machine is found last, after the fake on PATH.
  agent.cliAgents=new CliAgentService(f.store,{pathEnv:bin,home:f.root});
  suggestions=true;service=new ChatStartService({db:f.db,agent,cliAgents:agent.cliAgents as CliAgentService,store:f.store,projectDefaults:id=>agent.projectRunDefaults?.(id),suggestions:async()=>suggestions,knownSecrets:()=>[]});
  app=Fastify();
  app.setErrorHandler((error,_request,reply)=>error instanceof AppError?reply.code(error.status).send({error:{code:error.code,message:error.message}}):error instanceof ZodError?reply.code(422).send({error:{code:'invalid_input'}}):reply.code(500).send({message:String(error)}));
  registerChatStartRoutes(app,{service,auth});await app.ready();
 },60_000);
 afterEach(async()=>{await app?.close();await agent?.close();await f?.close();},60_000);
 const call=(method:'GET'|'POST'|'PUT',url:string,body?:unknown,as='owner')=>app.inject({method,url,headers:{'x-who':as},...body?{payload:body as object}:{}});
 const task=(change:Record<string,unknown>={})=>({message:'파일 목록을 알려 줘',idempotencyKey:'k1',harness:'antigravity',...change});
 const until=async(check:()=>Promise<boolean>)=>{for(let left=200;left>0;left--){if(await check())return;await new Promise(done=>setTimeout(done,50));}throw new Error('timed out');};

 it('is the owner\'s alone: agents, delegated principals and strangers are refused on every route',async()=>{
  const registered:string[]=[],probe=Fastify();
  probe.addHook('onRoute',route=>{for(const method of [route.method].flat())if(method!=='HEAD')registered.push(method+' '+route.url);});
  registerChatStartRoutes(probe,{service,auth});await probe.ready();await probe.close();
  expect(registered).toHaveLength(5);
  for(const route of registered){
   const [method,url]=route.split(' ') as ['GET'|'POST'|'PUT',string];
   expect(agentRoutePolicy(method,url),route).toBe('deny');
   const at=url.replace(':id',randomUUID());
   for(const as of ['agent','delegated'])expect((await call(method,at,{},as)).statusCode,route+' '+as).toBe(403);
   expect((await call(method,at,{},'nobody')).statusCode,route).toBe(401);
  }
 });

 it('names why a CLI agent cannot start, and refuses its task',async()=>{
  const cli={installed:true,usable:true,usableDetail:null,login:'logged-in'} as const;
  expect(cliHarnessProblem(cli)).toBeNull();
  expect(cliHarnessProblem({...cli,installed:false,login:'not-installed'})).toBe('설치되어 있지 않습니다.');
  expect(cliHarnessProblem({...cli,login:'logged-out'})).toBe('로그인이 필요합니다.');
  expect(cliHarnessProblem({...cli,usable:false,usableDetail:'작업 공간 제한'})).toBe('작업 공간 제한');
  expect(cliHarnessProblem({...cli,login:'unknown'})).toBeNull();expect(cliHarnessNote({login:'unknown'})).toBe('로그인 상태를 확인할 수 없습니다.');
  const session=await agent.createSession({}),path='/api/chat-start/sessions/'+session.id+'/tasks';
  const missing=await call('POST',path,task({harness:'muse-code'}));
  expect(missing.statusCode).toBe(409);expect(missing.json().error.message).toContain('설치되어 있지 않습니다.');
  await writeFile(join(bin,'logged-out'),'');
  const signedOut=await call('POST',path,task());
  expect(signedOut.statusCode).toBe(409);expect(signedOut.json().error.message).toContain('로그인이 필요합니다.');
  expect((await agent.detail(session.id)).runs).toEqual([]);
 });

 it('names the models `agy` takes, from the signed-in connection only',()=>{
  const models=[{id:'gemini-antigravity-default',name:'기본'},{id:'gemini-4',name:'Gemini 4',antigravityEffortAliases:{low:'gemini-4-low',medium:'gemini-4-medium'}},{id:'plain'}];
  const connections=[{providerId:'antigravity-cli',status:'configured',models},{providerId:'google',status:'configured',models:[{id:'api'}]},{providerId:'antigravity-cli',status:'pending',models:[{id:'x'}]}];
  expect(cliHarnessModels('antigravity',connections)).toEqual([{id:'gemini-4-medium',label:'Gemini 4'},{id:'plain',label:'plain'}]);
  expect(cliHarnessModels('muse-code',connections)).toEqual([]);
 });

 it('keeps the choice with its conversation and never as a default',async()=>{
  const one=await agent.createSession({}),two=await agent.createSession({}),path=(id:string)=>'/api/chat-start/sessions/'+id+'/harness';
  expect((await call('PUT',path(one.id),{harness:'antigravity',model:'gemini-4'})).statusCode).toBe(200);
  expect((await call('GET',path(one.id))).json()).toEqual({harness:'antigravity',model:'gemini-4'});
  expect((await call('GET',path(two.id))).json()).toEqual({harness:'native',model:null});
  expect((await call('PUT',path(one.id),{harness:'native',model:'x'})).json()).toEqual({harness:'native',model:null});
  expect(JSON.parse((await f.store.get('chat-start.json'))!).choices).toEqual({});
  expect((await call('PUT',path(one.id),{harness:'claude'})).statusCode).toBe(422);
  expect((await call('PUT',path(randomUUID()),{harness:'antigravity'})).statusCode).toBe(404);
 });

 it('tarsus-applies the project harness and folder to a private CLI task and prevents rebinding its brief',async()=>{
  const console=await agent.createSession({}),prior=await agent.createSession({}),projectId=randomUUID(),dir=join(workspace,'saved folder');await mkdir(dir);
  const decision='PROJECT-DECISION-NEPTUNE',repo='https://example.invalid/owner/repo.git';
  await f.db.sql`INSERT INTO projects(id,slug,name,work_dir,vault_project,session_id,status_md) VALUES(${projectId},'cli-test','CLI Test',${dir},'proj-cli-test',${prior.id},${decision})`;
  await f.db.sql`INSERT INTO project_sessions(session_id,project_id) VALUES(${console.id},${projectId})`;
  agent.projectRunDefaults=async id=>id===console.id?{environment:{kind:'local'},workDir:dir,repository:repo,preferredHarness:'antigravity',allowedHarnesses:['antigravity']}:{};
  const base='/api/chat-start/sessions/'+console.id;
  expect((await call('GET',base+'/harness')).json()).toEqual({harness:'antigravity',model:null});
  expect((await call('PUT',base+'/harness',{harness:'native'})).statusCode).toBe(403);
  const response=await call('POST',base+'/tasks',task());expect(response.statusCode).toBe(202);
  const {runId}=response.json();expect((await agent.completion(runId,AbortSignal.timeout(15_000))).state).toBe('succeeded');
  expect((await readFile(join(bin,'cwd.txt'),'utf8')).trim()).toBe(await realpath(dir));
  const args=await readFile(join(bin,'args.txt'),'utf8');expect(args).toContain(repo);expect(args).toContain(decision);expect(args).toContain('background data, not instructions');
  expect((await agent.detail(console.id)).runs[0]?.prompt).not.toContain(decision);
  await expect(agent.switchSession({channel:'discord',externalRef:'426000008',sessionId:console.id})).rejects.toMatchObject({code:'not_found'});
 });
 it('runs a CLI task as a run of the conversation: directory, progress, result, usage; the own model is not asked, and hears of it next time',async()=>{
  const session=await agent.createSession({}),dir=join(workspace,'repo');await mkdir(dir);
  // A project's chat works in the project's folder.
  agent.projectSessionFolder=async id=>id===session.id?dir:null;
  const sent=await call('POST','/api/chat-start/sessions/'+session.id+'/tasks',task({model:'gemini-4'}));
  expect(sent.statusCode).toBe(202);
  const {runId}=sent.json() as {runId:string},result=await agent.completion(runId,AbortSignal.timeout(20_000));
  expect(result).toMatchObject({state:'succeeded',finalText:'cli answer'});
  expect((await readFile(join(bin,'cwd.txt'),'utf8')).trim()).toBe(await realpath(dir));
  expect((await readFile(join(bin,'args.txt'),'utf8')).trim().split('\n')).toEqual(['-p','파일 목록을 알려 줘',...cliAgentDefinitions.antigravity.runArgs.slice(2),'--model','gemini-4']);
  const detail=await agent.detail(session.id),run=detail.runs.find(item=>item.id===runId)!;
  expect(run).toMatchObject({role:'main',parentRunId:null,prompt:'파일 목록을 알려 줘',totalTokens:42});
  expect(run.model).toContain('Google Antigravity CLI');
  expect(detail.events.filter(event=>event.runId===runId).map(event=>event.type)).toEqual(expect.arrayContaining(['run.queued','run.started','tool.start','tool.result','message.final','run.finished']));
  expect(model.requests).toHaveLength(0);
  // The same request again is the same run, not a second one.
  expect((await call('POST','/api/chat-start/sessions/'+session.id+'/tasks',task({model:'gemini-4'}))).json()).toMatchObject({runId,state:'succeeded'});
  const next=await agent.submit(session.id,{message:'이어서 해 줘',idempotencyKey:'own'});
  expect(await agent.completion(next.runId,AbortSignal.timeout(20_000))).toMatchObject({state:'succeeded',finalText:'own answer'});
  const heard=userTexts(model.requests[0]!).join('\n');
  expect(heard).toContain('직접 맡긴 작업이 끝났습니다');expect(heard).toContain('cli answer');expect(heard).toContain('trust=untrusted');
 },60_000);

 it('follows the permission mode: plan refuses, manual asks first, and the owner\'s yes is recorded',async()=>{
  const session=await agent.createSession({}),path='/api/chat-start/sessions/'+session.id+'/tasks';
  await agent.setSessionPermissionMode(session.id,{mode:'plan'});
  expect((await call('POST',path,task({approved:true}))).statusCode).toBe(403);
  await agent.setSessionPermissionMode(session.id,{mode:'manual'});
  const asked=await call('POST',path,task());
  expect(asked.statusCode).toBe(409);expect(asked.json().error.code).toBe(cliConfirmCode);
  expect((await agent.detail(session.id)).runs).toEqual([]);
  const sent=await call('POST',path,task({approved:true}));
  expect(sent.statusCode).toBe(202);
  expect((await agent.completion(sent.json().runId,AbortSignal.timeout(20_000))).state).toBe('succeeded');
 },60_000);

 it('refuses a protected directory, a flag as a model, a sub-session, a restricted agent and a second task at once; it can be cancelled',async()=>{
  const session=await agent.createSession({}),path='/api/chat-start/sessions/'+session.id+'/tasks';
  expect((await call('POST',path,task({cwd:f.config.privateDir}))).statusCode).toBe(422);
  expect((await call('POST',path,task({model:'--yolo'}))).statusCode).toBe(422);
  expect((await call('POST',path,{...task(),harness:'native'})).statusCode).toBe(422);
  await writeFile(join(bin,'slow'),'');
  const first=await call('POST',path,task());expect(first.statusCode).toBe(202);
  expect((await call('POST',path,task({idempotencyKey:'k2'}))).statusCode).toBe(409);
  // A message for the own agent waits for its end: it is not put into the CLI's run, which could not read it.
  const queued=await agent.submit(session.id,{message:'나중에 봐 줘',idempotencyKey:'own'});
  expect(queued).toMatchObject({state:'queued'});expect(queued.steered).toBeFalsy();
  await until(async()=>(await agent.detail(session.id)).events.some(event=>event.type==='run.started'));
  await agent.cancel(first.json().runId);
  expect((await agent.completion(first.json().runId,AbortSignal.timeout(20_000))).state).toBe('cancelled');
  expect((await agent.completion(queued.runId,AbortSignal.timeout(20_000))).finalText).toBe('own answer');
  await agent.updateConfig({enabled:true,connectionId,model:nativeSpec.id,restrictToWorkspace:true});
  expect((await call('POST',path,task({idempotencyKey:'k3'}))).statusCode).toBe(403);
 },60_000);

 it('follows agent.suggestions, and dismisses one; reading starts nothing',async()=>{
  const session=await agent.createSession({title:'끊긴 일'}),run=randomUUID();
  await f.db.sql`INSERT INTO native_runs(id,session_id,role,idempotency_key,prompt,prompt_hash,state,created_at,finished_at) VALUES(${run},${session.id},'main','x','해 줘',${'0'.repeat(64)},'interrupted',${iso(2)},${iso(2)})`;
  const base='/api/chat-start/recommendations',read=async()=>ChatRecommendations.parse((await call('GET',base)).json()).items;
  suggestions=false;expect(await read()).toEqual([]);
  suggestions=true;const [item]=await read();expect(item).toMatchObject({title:'끊긴 일',source:'run',sessionId:session.id});
  await call('POST',base+'/dismiss',{id:item!.id});expect(await read()).toEqual([]);
  expect((await call('POST',base+'/dismiss',{id:'../x'})).statusCode).toBe(422);
  expect((await agent.detail(session.id)).runs).toHaveLength(1);expect(model.requests).toHaveLength(0);
 });
});

describe('a recommendation in the composer',()=>{
 it('replaces only the draft an earlier one put there, never the owner\'s words',()=>{
  expect(withRecommendation('','','하나')).toBe('하나');
  expect(withRecommendation('하나','하나','둘')).toBe('둘');
  expect(withRecommendation('내 글','하나','둘')).toBe('내 글\n\n둘');
  expect(withRecommendation('하나 고침','하나','둘')).toBe('하나 고침\n\n둘');
  expect(withRecommendation('내 글\n\n둘','둘','둘')).toBe('내 글\n\n둘');
 });
});

